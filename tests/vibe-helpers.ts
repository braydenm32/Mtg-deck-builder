/* Test helpers for vibes: a small artwork index built in memory. */

/** A small artwork index in the VIB1 format: one row per [artwork ID, card ID, vector]. */
export function makeArtIndex(rows: [string, string, number[]][]): Uint8Array {
  const sorted = [...rows].sort((a, b) => a[0].localeCompare(b[0]));
  const oracles = [...new Set(sorted.map((r) => r[1]))].sort();
  const n = sorted.length;
  const d = 512;
  const m = oracles.length;
  const buf = new Uint8Array(16 + 16 * n + 4 * n + 16 * m + 4 * n + n * d);
  const view = new DataView(buf.buffer);
  buf.set([86, 73, 66, 49]); // "VIB1"
  view.setUint32(4, n, true);
  view.setUint32(8, d, true);
  view.setUint32(12, m, true);
  const uuid = (s: string, at: number) => {
    const hex = s.replace(/-/g, "");
    for (let i = 0; i < 16; i++) buf[at + i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  };
  let o = 16;
  sorted.forEach((r, i) => uuid(r[0], o + 16 * i));
  o += 16 * n;
  sorted.forEach((r, i) => view.setUint32(o + 4 * i, oracles.indexOf(r[1]), true));
  o += 4 * n;
  oracles.forEach((id, i) => uuid(id, o + 16 * i));
  o += 16 * m;
  const scaleAt = o;
  o += 4 * n;
  sorted.forEach((r, i) => {
    const v = r[2];
    const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
    const max = Math.max(...v.map((x) => Math.abs(x / norm))) || 1;
    const s = max / 127;
    view.setFloat32(scaleAt + 4 * i, s, true);
    for (let j = 0; j < d; j++) view.setInt8(o + i * d + j, Math.round((v[j] ?? 0) / norm / s));
  });
  return buf;
}

/** A unit-ish vector pointing mostly along `axis`, with a little of `other`. */
export const vec = (axis: number, other = 1, mix = 0) => Array.from({ length: 512 }, (_, j) => (j === axis ? 1 : j === other ? mix : 0));
