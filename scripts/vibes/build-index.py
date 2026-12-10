"""
Build vibe-data/art-vibes.bin: a CLIP picture embedding for every Commander-legal paper artwork,
so the app can score artworks against a vibe ("sexy", "cozy", "creepy") without any picture work
at run time. src/lib/vibes/art-index.ts reads it.

  pip install torch==2.15.0 torchvision==0.29.2 --index-url https://download.pytorch.org/whl/cpu
  pip install -r scripts/vibes/requirements.txt
  python -I scripts/vibes/build-index.py --model path/to/open_clip_model.safetensors --cache ~/vibe-cache

Only artworks missing from the current index (or the cache) are downloaded and embedded, so after a
new set it takes minutes; from nothing it is about 50,000 art crops (3.7 GB) and half an hour on a
4-core laptop. .github/workflows/vibe-index.yml runs it every week. The model must match the text
encoder's (export-text-model.py): CLIP ViT-B/32, LAION-2B (laion/CLIP-ViT-B-32-laion2B-s34B-b79K
on Hugging Face).

File format ("VIB1", little-endian):
  magic, uint32 N artworks, uint32 D (512), uint32 M cards
  N x 16 bytes   artwork (illustration) IDs: the old index's order, new ones added at the end
                 (so an update changes little of the file and git stores it cheaply)
  N x uint32     index of each artwork's card in the card list
  M x 16 bytes   card (oracle) IDs
  N x float32    scale of each embedding row
  N x D int8     embeddings (value = int8 * scale; rows have length ~1)
"""
import argparse, gzip, json, os, struct, sys, time, urllib.request, uuid
from concurrent.futures import ThreadPoolExecutor

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "..", "vibe-data", "art-vibes.bin")
UA = "mtg-deck-tutor/0.1 (personal Commander deck builder)"


def fetch(url, path=None):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    if path:
        with open(path + ".part", "wb") as f:
            f.write(data)
        os.replace(path + ".part", path)
    return data


def list_arts(bulk):
    """Commander-legal paper artworks: illustration ID -> (oracle ID, art crop URL)."""
    arts = {}
    with gzip.open(bulk, "rt") if bulk.endswith(".gz") else open(bulk) as f:
        for line in f:
            line = line.strip().rstrip(",")
            if not line or line in "[]":
                continue
            d = json.loads(line)
            if d.get("digital") or d.get("legalities", {}).get("commander") not in ("legal", "restricted"):
                continue
            face = (d.get("card_faces") or [{}])[0]
            ill = d.get("illustration_id") or face.get("illustration_id")
            uris = d.get("image_uris") or face.get("image_uris") or {}
            oracle = d.get("oracle_id") or face.get("oracle_id")
            if ill and oracle and uris.get("art_crop") and ill not in arts:
                arts[ill] = (oracle, uris["art_crop"])
    return arts


def read_index(path):
    """The current index as {illustration ID: (int8 row, scale)}, in file order."""
    if not os.path.exists(path):
        return {}
    buf = open(path, "rb").read()
    assert buf[:4] == b"VIB1"
    n, d, m = struct.unpack_from("<III", buf, 4)
    o = 16
    ids = [str(uuid.UUID(bytes=buf[o + 16 * i : o + 16 * i + 16])) for i in range(n)]
    o += 16 * n + 4 * n + 16 * m
    scales = np.frombuffer(buf, "<f4", n, o)
    o += 4 * n
    emb = np.frombuffer(buf, np.int8, n * d, o).reshape(n, d)
    return {ids[i]: (emb[i].copy(), float(scales[i])) for i in range(n)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--cache", required=True, help="folder for art crops and embeddings")
    ap.add_argument("--bulk", help="Scryfall unique_artwork file (downloaded when left out)")
    ap.add_argument("--threads", type=int, default=4)
    a = ap.parse_args()
    os.makedirs(os.path.join(a.cache, "art"), exist_ok=True)

    bulk = a.bulk
    if not bulk:
        info = json.loads(fetch("https://api.scryfall.com/bulk-data/unique-artwork"))
        bulk = os.path.join(a.cache, "unique-artwork.jsonl.gz")
        fetch(info.get("jsonl_download_uri") or info["download_uri"], bulk)
    arts = list_arts(bulk)
    print("artworks", len(arts), flush=True)

    have = read_index(OUT)
    cache_file = os.path.join(a.cache, "embeddings.npz")
    cached = {}
    if os.path.exists(cache_file):
        z = np.load(cache_file)
        cached = dict(zip(json.loads(str(z["ids"])), z["emb"]))
    todo = [ill for ill in arts if ill not in have and ill not in cached]
    print("to embed", len(todo), flush=True)

    if todo:
        def get(ill):
            path = os.path.join(a.cache, "art", ill + ".jpg")
            if os.path.exists(path):
                return True
            for attempt in range(4):
                try:
                    fetch(arts[ill][1], path)
                    return True
                except Exception:
                    time.sleep(2 * (attempt + 1))
            print("download failed", ill, flush=True)
            return False

        with ThreadPoolExecutor(8) as ex:
            ok = list(ex.map(get, todo))
        todo = [ill for ill, good in zip(todo, ok) if good]

        import open_clip, torch
        from PIL import Image

        torch.set_num_threads(a.threads)
        model, _, pre = open_clip.create_model_and_transforms("ViT-B-32", pretrained=a.model)
        model.eval()
        t = time.time()
        with torch.no_grad():
            for i in range(0, len(todo), 64):
                part = todo[i : i + 64]
                x = torch.stack([pre(Image.open(os.path.join(a.cache, "art", ill + ".jpg")).convert("RGB")) for ill in part])
                e = model.encode_image(x)
                e = (e / e.norm(dim=-1, keepdim=True)).numpy().astype(np.float32)
                for ill, row in zip(part, e):
                    cached[ill] = row
                if (i // 64) % 32 == 0:
                    print(f"embedded {i + len(part)} / {len(todo)} in {time.time() - t:.0f} s", flush=True)
                    np.savez(cache_file, ids=json.dumps(list(cached)), emb=np.stack(list(cached.values())))
        np.savez(cache_file, ids=json.dumps(list(cached)), emb=np.stack(list(cached.values())))

    # The old index's rows first (in their order, minus any artwork Scryfall dropped), then new ones.
    ids = [ill for ill in have if ill in arts] + sorted(ill for ill in arts if ill not in have and ill in cached)
    added = sum(1 for ill in ids if ill not in have)
    dropped = sum(1 for ill in have if ill not in arts)
    d = 512
    q = np.zeros((len(ids), d), np.int8)
    scales = np.zeros(len(ids), np.float32)
    for i, ill in enumerate(ids):
        if ill in cached:
            row = np.asarray(cached[ill], np.float32)
            s = float(np.abs(row).max()) / 127 or 1.0
            q[i] = np.clip(np.round(row / s), -127, 127).astype(np.int8)
            scales[i] = s
        else:
            q[i], scales[i] = have[ill]
    if not added and not dropped and len(have) == len(ids):
        print("no change", flush=True)
        return 0
    oracles = sorted({arts[ill][0] for ill in ids})
    oracle_at = {o: i for i, o in enumerate(oracles)}
    with open(OUT + ".part", "wb") as f:
        f.write(b"VIB1" + struct.pack("<III", len(ids), d, len(oracles)))
        f.write(b"".join(uuid.UUID(ill).bytes for ill in ids))
        f.write(np.array([oracle_at[arts[ill][0]] for ill in ids], "<u4").tobytes())
        f.write(b"".join(uuid.UUID(o).bytes for o in oracles))
        f.write(scales.astype("<f4").tobytes())
        f.write(q.tobytes())
    os.replace(OUT + ".part", OUT)
    print("wrote", OUT, len(ids), "artworks,", len(oracles), "cards,", os.path.getsize(OUT), "bytes", flush=True)
    print(f"added {added}, dropped {dropped}", flush=True)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(f"Vibe artwork index: {added} new artworks, {dropped} dropped, {len(ids)} in all.\n")


if __name__ == "__main__":
    sys.exit(main())
