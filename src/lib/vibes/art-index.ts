import { dataFile } from "@/lib/data-files";

/*
 * Every Commander-legal artwork's CLIP picture embedding (vibe-data/art-vibes.bin, built offline by
 * scripts/vibes/build-index.py), for scoring artworks against a vibe. About 48,000 artworks as
 * int8 rows of 512; loaded once per server and kept in memory (~26 MB).
 */

export const DIM = 512;

export type ArtIndex = {
  size: number;
  /** Artwork (illustration) ID -> row. */
  row: Map<string, number>;
  /** Row -> artwork ID. */
  ids: string[];
  /** Row -> the card (oracle ID) it belongs to. */
  oracleOf: (row: number) => string;
  /** Card (oracle ID) -> its artworks' rows. */
  rowsOf: (oracleId: string) => readonly number[];
  /** Dot products of every artwork with `q` (length DIM). */
  scores: (q: Float32Array) => Float32Array;
  /** One artwork's embedding (as stored, length ~1). */
  vector: (row: number) => Float32Array;
};

const hex = (b: Uint8Array, o: number) => {
  let s = "";
  for (let i = 0; i < 16; i++) s += b[o + i].toString(16).padStart(2, "0");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
};

export function readArtIndex(buf: Uint8Array): ArtIndex {
  if (String.fromCharCode(...buf.subarray(0, 4)) !== "VIB1") throw new Error("Not an artwork index");
  // An aligned copy, so the scales can be a Float32Array view.
  const data = new Uint8Array(buf.byteLength);
  data.set(buf);
  const view = new DataView(data.buffer);
  const n = view.getUint32(4, true);
  const d = view.getUint32(8, true);
  const m = view.getUint32(12, true);
  if (d !== DIM) throw new Error(`Artwork index has ${d} dimensions, expected ${DIM}`);
  let o = 16;
  const ids: string[] = new Array(n);
  for (let i = 0; i < n; i++) ids[i] = hex(data, o + 16 * i);
  o += 16 * n;
  const oracleIdx = new Uint32Array(data.buffer, o, n);
  o += 4 * n;
  const oracles: string[] = new Array(m);
  for (let i = 0; i < m; i++) oracles[i] = hex(data, o + 16 * i);
  o += 16 * m;
  const scales = new Float32Array(data.buffer, o, n);
  o += 4 * n;
  const emb = new Int8Array(data.buffer, o, n * d);

  const row = new Map(ids.map((id, i) => [id, i]));
  const byOracle = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const k = oracles[oracleIdx[i]];
    const had = byOracle.get(k);
    if (had) had.push(i);
    else byOracle.set(k, [i]);
  }
  return {
    size: n,
    row,
    ids,
    oracleOf: (r) => oracles[oracleIdx[r]],
    rowsOf: (oracleId) => byOracle.get(oracleId) ?? [],
    scores(q) {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const base = i * d;
        let acc = 0;
        for (let j = 0; j < d; j++) acc += emb[base + j] * q[j];
        out[i] = acc * scales[i];
      }
      return out;
    },
    vector(r) {
      const v = new Float32Array(d);
      for (let j = 0; j < d; j++) v[j] = emb[r * d + j] * scales[r];
      return v;
    },
  };
}

let cached: ArtIndex | null | undefined;
let loading: Promise<ArtIndex | null> | undefined;

/**
 * The index, or null when vibe-data/art-vibes.bin can't be had (vibes then fit nothing). On Vercel
 * it's fetched once per instance (src/lib/data-files.ts); a failed fetch is tried again next time.
 */
export function artIndex(): Promise<ArtIndex | null> {
  if (cached !== undefined) return Promise.resolve(cached);
  loading ??= dataFile("vibe-data/art-vibes.bin").then(
    (b) => (cached = readArtIndex(b)),
    (e) => {
      console.error("[vibes] no artwork index:", e instanceof Error ? e.message : e);
      loading = undefined;
      return null;
    },
  );
  return loading;
}

/** For tests: use this index instead of the file. */
export function setArtIndexForTest(index: ArtIndex | null | undefined) {
  cached = index;
  loading = undefined;
}
