/**
 * Recognising a card from its picture: the artwork goes through the art
 * network (artnet.ts), and the result is compared with every printing's
 * artwork in a prebuilt index (scanner-data/art-index.bin, made by
 * scripts/scanner/build-art-index.mts from Scryfall's small card images).
 *
 * The picture tells which card it is, and usually which artwork, but not which
 * of several reprints with the same artwork: the collector line decides that
 * (identify.ts).
 *
 * Index file: "MTGI", u32 header length, JSON header, padding to 4 bytes,
 * then float32 mean[features], float32 projection[features x dims],
 * 16-byte Scryfall ids [count], int8 vectors [count x dims].
 *
 * Rows added since the whitening was computed (a new set, `npm run scan:index -- --append`) are also
 * kept on their own (scanner-data/art-added.bin, "MTGA": u32 header length, JSON header, padding,
 * 16-byte ids [count], int8 vectors [count x dims]), so a phone that has an earlier index of the same
 * whitening rebuilds the new one from that small file instead of downloading 16 MB again.
 */
import type { ArtNet } from './artnet';
import { cropFraction, resizeRGBA, type RGBAImage } from './image';
import { ART_REGION } from './layout';

/** Scryfall's "small" image size: the index is made from these. */
export const THUMB_WIDTH = 146;
export const THUMB_HEIGHT = 204;

export interface ArtIndexHeader {
  version: number;
  /** Which network made the vectors (must match the art network file). */
  net: string;
  features: number;
  dims: number;
  count: number;
  /** int8 value = round(component * scale). */
  scale: number;
  builtAt: string;
  /**
   * When the whitening (mean, projection, scale) was computed: rows added later with the same
   * whitening (`mergeArtIndex`) keep it. Missing on an index never added to: then it's `builtAt`.
   */
  whitening?: string;
}

export interface ArtMatch {
  /** Scryfall id of the printing. */
  id: string;
  /** Cosine similarity, about 0.3-0.5 for unrelated art and 0.6-0.9 for the same art in a photo. */
  similarity: number;
}

/**
 * The network's input for a card (any size, upright): its art box, resized. A photo's card is
 * cropped at full size (keeping the detail beats copying the index's blurrier thumbnails: 16 of
 * 20 real photos right instead of 15).
 */
export function artInput(card: RGBAImage, width: number, height: number): RGBAImage {
  return resizeRGBA(cropFraction(card, ART_REGION), width, height);
}

/** Network features -> the index's comparable vector (square root, centred, projected, unit length). */
export function projectFeatures(features: Float32Array, mean: Float32Array, projection: Float32Array, dims: number): Float32Array {
  const f = features.length;
  const centred = new Float32Array(f);
  for (let i = 0; i < f; i++) centred[i] = Math.sqrt(Math.max(features[i], 0)) - mean[i];
  const out = new Float32Array(dims);
  for (let i = 0; i < f; i++) {
    const c = centred[i];
    if (c === 0) continue;
    const row = i * dims;
    for (let d = 0; d < dims; d++) out[d] += c * projection[row + d];
  }
  let n = 0;
  for (let d = 0; d < dims; d++) n += out[d] * out[d];
  n = Math.sqrt(n) || 1;
  for (let d = 0; d < dims; d++) out[d] /= n;
  return out;
}

function hex(bytes: Uint8Array, at: number): string {
  let s = "";
  for (let i = 0; i < 16; i++) {
    s += bytes[at + i].toString(16).padStart(2, "0");
    if (i === 3 || i === 5 || i === 7 || i === 9) s += "-";
  }
  return s;
}

export function uuidBytes(id: string): Uint8Array {
  const h = id.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(h)) throw new Error(`Not a Scryfall id: ${id}`);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Writes an index file (the build script and tests). `vectors` are unit vectors, count x dims. */
export function encodeArtIndex(opts: {
  net: string;
  mean: Float32Array;
  projection: Float32Array;
  ids: string[];
  vectors: Float32Array;
  builtAt?: string;
}): Uint8Array {
  const features = opts.mean.length;
  const dims = opts.projection.length / features;
  const count = opts.ids.length;
  let maxAbs = 1e-9;
  for (const v of opts.vectors) maxAbs = Math.max(maxAbs, Math.abs(v));
  const scale = 127 / maxAbs;
  const header: ArtIndexHeader = { version: 1, net: opts.net, features, dims, count, scale, builtAt: opts.builtAt ?? new Date().toISOString() };
  const head = new TextEncoder().encode(JSON.stringify(header));
  let at = 8 + head.length;
  at += (4 - (at % 4)) % 4;
  const out = new Uint8Array(at + (features + features * dims) * 4 + count * (16 + dims));
  out.set([77, 84, 71, 73]); // "MTGI"
  new DataView(out.buffer).setUint32(4, head.length, true);
  out.set(head, 8);
  out.set(new Uint8Array(Float32Array.from(opts.mean).buffer), at);
  at += features * 4;
  out.set(new Uint8Array(Float32Array.from(opts.projection).buffer), at);
  at += features * dims * 4;
  opts.ids.forEach((id, i) => out.set(uuidBytes(id), at + i * 16));
  at += count * 16;
  const q = new Int8Array(out.buffer, at, count * dims);
  for (let i = 0; i < count * dims; i++) q[i] = Math.round(opts.vectors[i] * scale);
  return out;
}

/**
 * The Scryfall ids in an index file, row by row (16 bytes each), without the vectors: the phone
 * keeps these beside its card list (devicecards.ts) while the index itself goes to a worker.
 */
export function artIndexIds(buffer: ArrayBuffer | Uint8Array): { header: ArtIndexHeader; ids: Uint8Array } {
  const src = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (String.fromCharCode(...src.subarray(0, 4)) !== "MTGI") throw new Error("Not an art index file");
  const len = new DataView(src.buffer, src.byteOffset, src.byteLength).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(src.subarray(8, 8 + len))) as ArtIndexHeader;
  let at = 8 + len;
  at += (4 - (at % 4)) % 4;
  at += (header.features + header.features * header.dims) * 4;
  if (src.length < at + header.count * 16) throw new Error("Art index file is cut short");
  return { header, ids: src.slice(at, at + header.count * 16) };
}

/** Rows to add to an index: ids (16 bytes each) and int8 vectors, both in id order. */
export interface ArtRows {
  /** The whitening these vectors were made with (the index's `whitening`, else its `builtAt`). */
  whitening: string;
  dims: number;
  ids: Uint8Array;
  vectors: Int8Array;
}

/** Where an index file's parts start. */
function layout(src: Uint8Array): { header: ArtIndexHeader; headEnd: number; idsAt: number; vecAt: number } {
  if (String.fromCharCode(...src.subarray(0, 4)) !== "MTGI") throw new Error("Not an art index file");
  const len = new DataView(src.buffer, src.byteOffset, src.byteLength).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(src.subarray(8, 8 + len))) as ArtIndexHeader;
  let at = 8 + len;
  at += (4 - (at % 4)) % 4;
  const headEnd = at;
  const idsAt = at + (header.features + header.features * header.dims) * 4;
  const vecAt = idsAt + header.count * 16;
  if (src.length < vecAt + header.count * header.dims) throw new Error("Art index file is cut short");
  return { header, headEnd, idsAt, vecAt };
}

/** The whitening an index's vectors were made with. */
export const whiteningOf = (h: ArtIndexHeader) => h.whitening ?? h.builtAt;

/**
 * An index with `rows` added (those it doesn't have yet), in id order, under a new `builtAt`. The
 * vectors must have been made with the index's own whitening. The same rows added to any earlier
 * index of that whitening give the same bytes, which is how a phone checks its rebuilt copy.
 */
export function mergeArtIndex(index: Uint8Array, rows: ArtRows, builtAt: string): Uint8Array {
  const { header, headEnd, idsAt, vecAt } = layout(index);
  if (rows.whitening !== whiteningOf(header) || rows.dims !== header.dims) throw new Error("These rows were made with another whitening");
  const { dims } = header;
  const oldCount = header.count;
  const addCount = rows.ids.length / 16;
  // Walk both id lists in order; an id in both is kept once (the index's own copy).
  const order: number[] = []; // >= 0: row of the index; < 0: -(row of `rows`) - 1
  let i = 0;
  let j = 0;
  while (i < oldCount || j < addCount) {
    const c = i >= oldCount ? 1 : j >= addCount ? -1 : compareBytes(index, idsAt + i * 16, rows.ids, j * 16);
    if (c < 0) order.push(i++);
    else if (c > 0) order.push(-(j++) - 1);
    else {
      order.push(i++);
      j++;
    }
  }
  const count = order.length;
  const next: ArtIndexHeader = { version: header.version, net: header.net, features: header.features, dims, count, scale: header.scale, builtAt, whitening: whiteningOf(header) };
  const head = new TextEncoder().encode(JSON.stringify(next));
  let at = 8 + head.length;
  at += (4 - (at % 4)) % 4;
  const floats = idsAt - headEnd;
  const out = new Uint8Array(at + floats + count * (16 + dims));
  out.set([77, 84, 71, 73]); // "MTGI"
  new DataView(out.buffer).setUint32(4, head.length, true);
  out.set(head, 8);
  out.set(index.subarray(headEnd, idsAt), at);
  const outIds = at + floats;
  const outVec = outIds + count * 16;
  const added = new Uint8Array(rows.vectors.buffer, rows.vectors.byteOffset, rows.vectors.byteLength);
  order.forEach((r, k) => {
    if (r >= 0) {
      out.set(index.subarray(idsAt + r * 16, idsAt + r * 16 + 16), outIds + k * 16);
      out.set(index.subarray(vecAt + r * dims, vecAt + (r + 1) * dims), outVec + k * dims);
    } else {
      const a = -r - 1;
      out.set(rows.ids.subarray(a * 16, a * 16 + 16), outIds + k * 16);
      out.set(added.subarray(a * dims, (a + 1) * dims), outVec + k * dims);
    }
  });
  return out;
}

/** The whitening, scale and network of an index, to make vectors for rows to add to it. */
export function artIndexBasis(index: Uint8Array): { header: ArtIndexHeader; mean: Float32Array; projection: Float32Array; has: (id: string) => boolean } {
  const { header, headEnd, idsAt } = layout(index);
  const floats = (from: number, n: number) => {
    const out = new Float32Array(n);
    new Uint8Array(out.buffer).set(index.subarray(from, from + n * 4));
    return out;
  };
  const mean = floats(headEnd, header.features);
  const projection = floats(headEnd + header.features * 4, header.features * header.dims);
  const ids = new Set<string>();
  for (let r = 0; r < header.count; r++) ids.add(hex(index, idsAt + r * 16));
  return { header, mean, projection, has: (id) => ids.has(id) };
}

/** Unit vectors (count x dims) as int8 at an index's scale (anything beyond it is clipped). */
export function quantize(vectors: Float32Array, scale: number): Int8Array {
  return Int8Array.from(vectors, (v) => Math.max(-127, Math.min(127, Math.round(v * scale))));
}

/** Writes rows to add (see the top of this file). `ids` in any order: they're sorted here. */
export function encodeArtRows(rows: { whitening: string; dims: number; ids: string[]; vectors: Int8Array }): Uint8Array {
  const order = rows.ids.map((id, k) => ({ id: uuidBytes(id), k })).sort((a, b) => compareBytes(a.id, 0, b.id, 0));
  const header = { version: 1, whitening: rows.whitening, dims: rows.dims, count: order.length };
  const head = new TextEncoder().encode(JSON.stringify(header));
  let at = 8 + head.length;
  at += (4 - (at % 4)) % 4;
  const out = new Uint8Array(at + order.length * (16 + rows.dims));
  out.set([77, 84, 71, 65]); // "MTGA"
  new DataView(out.buffer).setUint32(4, head.length, true);
  out.set(head, 8);
  const vecAt = at + order.length * 16;
  order.forEach(({ id, k }, n) => {
    out.set(id, at + n * 16);
    out.set(new Uint8Array(rows.vectors.buffer, rows.vectors.byteOffset + k * rows.dims, rows.dims), vecAt + n * rows.dims);
  });
  return out;
}

export function decodeArtRows(buffer: ArrayBuffer | Uint8Array): ArtRows {
  const src = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (String.fromCharCode(...src.subarray(0, 4)) !== "MTGA") throw new Error("Not an added-rows file");
  const len = new DataView(src.buffer, src.byteOffset, src.byteLength).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(src.subarray(8, 8 + len))) as { whitening: string; dims: number; count: number };
  let at = 8 + len;
  at += (4 - (at % 4)) % 4;
  if (src.length < at + header.count * (16 + header.dims)) throw new Error("Added-rows file is cut short");
  const ids = src.slice(at, at + header.count * 16);
  const vectors = new Int8Array(header.count * header.dims);
  new Uint8Array(vectors.buffer).set(src.subarray(at + header.count * 16, at + header.count * (16 + header.dims)));
  return { whitening: header.whitening, dims: header.dims, ids, vectors };
}

function compareBytes(a: Uint8Array, ai: number, b: Uint8Array, bi: number): number {
  for (let k = 0; k < 16; k++) {
    const d = a[ai + k] - b[bi + k];
    if (d) return d;
  }
  return 0;
}

export class ArtIndex {
  readonly header: ArtIndexHeader;
  readonly mean: Float32Array;
  readonly projection: Float32Array;
  private readonly ids: Uint8Array;
  private readonly vectors: Int8Array;

  constructor(buffer: ArrayBuffer | Uint8Array) {
    const src = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (String.fromCharCode(...src.subarray(0, 4)) !== "MTGI") throw new Error("Not an art index file");
    const len = new DataView(src.buffer, src.byteOffset, src.byteLength).getUint32(4, true);
    this.header = JSON.parse(new TextDecoder().decode(src.subarray(8, 8 + len))) as ArtIndexHeader;
    const { features, dims, count } = this.header;
    let at = 8 + len;
    at += (4 - (at % 4)) % 4;
    // Copy into aligned arrays (the file's buffer may start anywhere).
    const floats = (n: number) => {
      const out = new Float32Array(n);
      new Uint8Array(out.buffer).set(src.subarray(at, at + n * 4));
      at += n * 4;
      return out;
    };
    this.mean = floats(features);
    this.projection = floats(features * dims);
    if (src.length < at + count * (16 + dims)) throw new Error("Art index file is cut short");
    // Copies, not views: a Node Buffer's slice shares (and may start partway into) a bigger buffer.
    this.ids = new Uint8Array(count * 16);
    this.ids.set(src.subarray(at, at + count * 16));
    at += count * 16;
    this.vectors = new Int8Array(count * dims);
    new Uint8Array(this.vectors.buffer).set(src.subarray(at, at + count * dims));
  }

  get size(): number {
    return this.header.count;
  }

  id(row: number): string {
    return hex(this.ids, row * 16);
  }

  vector(features: Float32Array): Float32Array {
    return projectFeatures(features, this.mean, this.projection, this.header.dims);
  }

  /** The `k` printings whose art is most like `vec` (a unit vector from `vector`), best first. */
  search(vec: Float32Array, k = 40): ArtMatch[] {
    const { dims, count, scale } = this.header;
    const v = this.vectors;
    const topSim = new Float32Array(k).fill(-Infinity);
    const topRow = new Int32Array(k).fill(-1);
    let floor = -Infinity;
    for (let r = 0, o = 0; r < count; r++, o += dims) {
      let s = 0;
      for (let d = 0; d < dims; d++) s += vec[d] * v[o + d];
      if (s <= floor) continue;
      // Insert into the sorted top list.
      let i = k - 1;
      while (i > 0 && topSim[i - 1] < s) {
        topSim[i] = topSim[i - 1];
        topRow[i] = topRow[i - 1];
        i--;
      }
      topSim[i] = s;
      topRow[i] = r;
      floor = topSim[k - 1];
    }
    const out: ArtMatch[] = [];
    for (let i = 0; i < k && topRow[i] >= 0; i++) out.push({ id: this.id(topRow[i]), similarity: topSim[i] / scale });
    return out;
  }
}

/** Network + index: card picture in, the most similar printings out. */
export class ArtRecognizer {
  constructor(
    readonly net: ArtNet,
    readonly index: ArtIndex,
  ) {}

  /** Vector for a flattened, upright card (any size). */
  vectorFor(card: RGBAImage): Float32Array {
    const input = artInput(card, this.net.width, this.net.height);
    return this.index.vector(this.net.embed(input.data));
  }

  match(card: RGBAImage, k = 40): ArtMatch[] {
    return this.index.search(this.vectorFor(card), k);
  }
}
