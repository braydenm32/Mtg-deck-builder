"""
Write tensors in the small "TPK1" format that src/lib/vibes/tensor-pack.ts reads:

  b"TPK1", uint32 header length, header JSON, zero padding to 16 bytes, then the data.
  header = {"meta": {...}, "tensors": {name: {"dtype", "shape", "offset", "scales"?}}}

dtype "f32" is little-endian float32. dtype "i8" is int8 with one float32 scale per row
(value = int8 * scale), for weight matrices stored as (out, in).
"""
import json, struct
import numpy as np


def quantize_rows(w: np.ndarray):
    w = np.asarray(w, dtype=np.float32)
    rows = w.reshape(w.shape[0], -1)
    scale = np.abs(rows).max(axis=1) / 127.0
    scale[scale == 0] = 1.0
    q = np.clip(np.round(rows / scale[:, None]), -127, 127).astype(np.int8)
    return q.reshape(w.shape), scale.astype(np.float32)


def write_pack(path: str, tensors: dict, meta: dict | None = None, int8: set | None = None):
    int8 = int8 or set()
    blobs = []
    header = {"meta": meta or {}, "tensors": {}}
    offset = 0

    def add(arr: np.ndarray) -> int:
        nonlocal offset
        b = arr.tobytes()
        at = offset
        blobs.append(b)
        offset += len(b)
        pad = (-offset) % 16
        if pad:
            blobs.append(b"\0" * pad)
            offset += pad
        return at

    for name, t in tensors.items():
        t = np.asarray(t, dtype=np.float32)
        if name in int8:
            q, s = quantize_rows(t)
            header["tensors"][name] = {"dtype": "i8", "shape": list(t.shape), "offset": add(q), "scales": add(s)}
        else:
            header["tensors"][name] = {"dtype": "f32", "shape": list(t.shape), "offset": add(t.astype("<f4"))}
    h = json.dumps(header, separators=(",", ":")).encode()
    start = 8 + len(h)
    start += (-start) % 16
    with open(path, "wb") as f:
        f.write(b"TPK1" + struct.pack("<I", len(h)) + h)
        f.write(b"\0" * (start - 8 - len(h)))
        for b in blobs:
            f.write(b)
