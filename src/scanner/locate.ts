/**
 * Finds roughly where a card is in a photo, anywhere in the frame.
 *
 * detectCard() fits the card's edges precisely, but only near a guide box. In
 * an uploaded photo the card can sit anywhere and fill a third of the frame,
 * so this first finds the card as a blob that stands out from the table:
 *
 *   1. Shrink the photo and estimate the background from the frame's border.
 *   2. Mark pixels that differ from it (colour, brightness or local detail).
 *   3. Close small gaps, take connected blobs, and score each one on size,
 *      card shape and how solidly it fills its box.
 *
 * Paper notes, fingers and table clutter lose on shape or solidity. The
 * result is a guide rect for detectCard(), which then finds the true edges.
 */
import { CARD_ASPECT, type CardDetection, detectCard, type Point, type Quad } from './geometry';
import { crop, type RGBAImage, type Rect } from './image';

const WORK = 240; // long side of the working image

export interface LocatedCard {
  /** Axis-aligned box around the card, in frame pixels. */
  rect: Rect;
  /** Smallest rotated rectangle around the card blob (TL, TR, BR, BL), in frame pixels. */
  quad: Quad;
  /** 0..1, how card-like the winning blob was. */
  score: number;
  /** The rectangle is the blob's solid body, not its whole outline (see solidRect). */
  body: boolean;
  /**
   * A second reading of the same blob: its solid body when `quad` is its whole outline, or the
   * other way round. Which is the card depends on what the blob is made of.
   */
  alt?: { quad: Quad; rect: Rect; score: number; body: boolean };
}

export function locateCard(frame: RGBAImage): LocatedCard | null {
  const { mask, w, h, scale } = foregroundMask(frame);
  let best = bestBlob(mask, w, h);
  // A hand or sleeve touching the card merges into one blob; cutting thin
  // bridges (an opening) usually frees the card.
  for (const r of [2, 4]) {
    if (best && best.score >= 0.6) break;
    const opened = dilate(erode(mask, w, h, r), w, h, r);
    const alt = bestBlob(opened, w, h, false);
    if (alt && (!best || alt.score > best.score)) best = alt;
  }
  if (!best || best.score < 0.3) return null;
  const place = (found: Scored): { quad: Quad; rect: Rect } => {
    let quad = found.box.map((p) => ({ x: p.x / scale, y: p.y / scale })) as Quad;
    // A card lying sideways: start the corners at the bottom-left so the
    // flattened image comes out portrait (reading handles the other way up).
    if (dist(quad[0], quad[1]) > dist(quad[0], quad[3])) quad = [quad[3], quad[0], quad[1], quad[2]];
    const b = found.bounds;
    return { quad, rect: { x: b.x0 / scale, y: b.y0 / scale, width: (b.x1 - b.x0 + 1) / scale, height: (b.y1 - b.y0 + 1) / scale } };
  };
  const alt = best.alt && best.alt.score >= 0.3 ? { ...place(best.alt), score: best.alt.score, body: best.alt.body } : undefined;
  return { score: best.score, body: best.body, ...place(best), ...(alt ? { alt } : {}) };
}

/**
 * Finds the card anywhere in the photo: locate the blob, then fit its edges
 * precisely in a crop around it. If the edge fit disagrees with the blob
 * (it latched onto a note or a shadow), the blob's own rectangle is used.
 */
export function detectCardAnywhere(frame: RGBAImage): CardDetection | null {
  const loc = locateCard(frame);
  if (!loc) return null;
  // The blob may have been read two ways. Where the card's true edges are found around both, the
  // larger is the card (the smaller is the frame inside its border); around one, that one.
  const tries = [loc, ...(loc.alt ? [loc.alt] : [])].map((c) => ({ ...fitEdges(frame, c), body: c.body }));
  const fitted = tries.filter((t) => t.fitted).sort((a, b) => quadArea(b.detection.quad) - quadArea(a.detection.quad));
  if (fitted.length) return fitted[0].detection;
  // No edges found: the blob's outline will do, roughly. Its solid body only when that is very
  // card-like: on a table close to the card's own colour the blob is ragged, and so is a rectangle
  // cut from it.
  const rough = [loc, ...(loc.alt ? [loc.alt] : [])].findIndex((c) => !c.body || c.score >= PLAIN_ENOUGH);
  return rough < 0 ? null : tries[rough].detection;
}

function quadArea(q: Quad): number {
  let a = 0;
  for (let i = 0; i < 4; i++) a += q[i].x * q[(i + 1) % 4].y - q[(i + 1) % 4].x * q[i].y;
  return Math.abs(a) / 2;
}

/** The card's edges, fitted in a crop around a rough rectangle; `fitted` is false when the rectangle itself had to do. */
function fitEdges(frame: RGBAImage, loc: { quad: Quad; rect: Rect; score: number }): { detection: CardDetection; fitted: boolean } {
  const q = loc.quad;
  const cardW = (dist(q[0], q[1]) + dist(q[3], q[2])) / 2;
  const cardH = (dist(q[0], q[3]) + dist(q[1], q[2])) / 2;
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
  const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
  const fallback = { detection: { quad: q, confidence: loc.score * 0.8, usedGuide: false }, fitted: false };

  // Work on a crop around the card so the edge fit sees it at full resolution.
  const margin = 0.2;
  const box = {
    x: Math.max(0, Math.floor(loc.rect.x - loc.rect.width * margin)),
    y: Math.max(0, Math.floor(loc.rect.y - loc.rect.height * margin)),
    width: 0,
    height: 0,
  };
  box.width = Math.min(frame.width - box.x, Math.ceil(loc.rect.width * (1 + 2 * margin)));
  box.height = Math.min(frame.height - box.y, Math.ceil(loc.rect.height * (1 + 2 * margin)));
  const sub = crop(frame, box);
  // Only portrait cards go to the edge fitter (its guide and checks assume it).
  if (cardW > cardH) return fallback;
  const guide = { x: cx - box.x - cardW / 2, y: cy - box.y - cardH / 2, width: cardW, height: cardH };
  const d = detectCard(sub, guide, { band: 0.05, nearest: true });
  if (d.usedGuide) return fallback;
  const quad = d.quad.map((p) => ({ x: p.x + box.x, y: p.y + box.y })) as Quad;
  // Corners must agree with the blob's rectangle to within 4% of the card's diagonal.
  const tol = 0.04 * Math.hypot(cardW, cardH);
  if (quad.some((p, i) => dist(p, q[i]) > tol)) return fallback;
  return { detection: { quad, confidence: d.confidence, usedGuide: false }, fitted: true };
}

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * How card-like a rectangle must be to be taken on its own. Below this, a blob's plain outline
 * isn't trusted and its solid body is looked for as well (see solidRect).
 */
const PLAIN_ENOUGH = 0.75;

/** A rectangle read from a blob: its corners, how card-like it is, and the pixel box around it. */
type Scored = { box: Quad; score: number; body: boolean; bounds: { x0: number; y0: number; x1: number; y1: number } };

function bestBlob(mask: Uint8Array, w: number, h: number, bodies = true): (Scored & { alt?: Scored }) | null {
  let best: (Scored & { alt?: Scored }) | null = null;
  const scored = (box: Quad, filled: number, bounds: Scored['bounds'], body = false): Scored => {
    const touchesEdge = bounds.x0 <= 0 || bounds.y0 <= 0 || bounds.x1 >= w - 1 || bounds.y1 >= h - 1;
    const side1 = Math.hypot(box[1].x - box[0].x, box[1].y - box[0].y);
    const side2 = Math.hypot(box[3].x - box[0].x, box[3].y - box[0].y);
    const aspect = Math.min(side1, side2) / Math.max(side1, side2, 1);
    const aspectFit = Math.max(0, 1 - Math.abs(aspect - CARD_ASPECT) / 0.25);
    const solidity = filled / Math.max(1, side1 * side2);
    const areaFrac = filled / (w * h);
    return { box, bounds, body, score: aspectFit * Math.min(1, solidity / 0.9) * Math.sqrt(Math.min(1, areaFrac / 0.12)) * (touchesEdge ? 0.5 : 1) };
  };
  for (const blob of components(mask, w, h)) {
    if (blob.area / (w * h) < 0.02) continue;
    const plain = scored(minAreaRect(blob.boundary, w), blob.area, blob);
    let pick: Scored & { alt?: Scored } = plain;
    if (bodies && plain.score < PLAIN_ENOUGH) {
      // Something clings to the card (a fingertip, a shadow, specks of a rough cloth) and pulls the
      // outline out of shape: its solid body may be the card instead.
      const solid = solidRect(blob.pixels, w);
      if (solid && solid.filled / (w * h) >= 0.02) {
        const xs = solid.box.map((p) => p.x);
        const ys = solid.box.map((p) => p.y);
        const clampTo = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
        const bounds = { x0: clampTo(Math.min(...xs), w - 1), y0: clampTo(Math.min(...ys), h - 1), x1: clampTo(Math.max(...xs) - 1, w - 1), y1: clampTo(Math.max(...ys) - 1, h - 1) };
        const body = scored(solid.box, solid.filled, bounds, true);
        pick = body.score > plain.score ? { ...body, alt: plain } : { ...plain, alt: body };
      }
    }
    if (!best || pick.score > best.score) best = pick;
  }
  return best;
}

/**
 * The solid rectangle inside a blob, ignoring what sticks out of it. Along each side of a card
 * the blob is as deep as the card is long; a fingertip or a patch of specks clinging to it is far
 * shallower. So the rectangle spans the columns (then the rows) at least half as deep as the body,
 * at the turn (up to ±20°) where that rectangle is most completely filled. Corners TL, TR, BR, BL.
 */
function solidRect(pixels: number[], w: number): { box: Quad; filled: number } | null {
  const n = pixels.length;
  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = (pixels[i] % w) + 0.5;
    ys[i] = Math.floor(pixels[i] / w) + 0.5;
  }
  const us = new Float32Array(n);
  const vs = new Float32Array(n);
  type Fit = { fill: number; filled: number; deg: number; a: number; u0: number; u1: number; v0: number; v1: number };
  const at = (deg: number): Fit | null => {
    const a = (deg * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i < n; i++) {
      const u = xs[i] * c + ys[i] * s;
      const v = -xs[i] * s + ys[i] * c;
      us[i] = u;
      vs[i] = v;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    // Across, then down within that span, then across again within those rows: what sticks out
    // on one side must not count towards the depth on another.
    let [u0, u1] = body(us, vs, uMin, uMax, -Infinity, Infinity);
    const [v0, v1] = body(vs, us, vMin, vMax, u0, u1);
    [u0, u1] = body(us, vs, uMin, uMax, v0, v1);
    if (u1 - u0 < 4 || v1 - v0 < 4) return null;
    let filled = 0;
    for (let i = 0; i < n; i++) if (us[i] >= u0 && us[i] <= u1 && vs[i] >= v0 && vs[i] <= v1) filled++;
    return { fill: filled / ((u1 - u0) * (v1 - v0)), filled, deg, a, u0, u1, v0, v1 };
  };
  // Every 4 degrees first, then every degree around the best (this runs on each camera frame).
  let best: Fit | null = null;
  const consider = (deg: number) => {
    const fit = at(deg);
    if (fit && (!best || fit.fill > best.fill)) best = fit;
  };
  for (let deg = -20; deg <= 20; deg += 4) consider(deg);
  const coarse = (best as Fit | null)?.deg;
  if (coarse !== undefined) for (const d of [-2, -1, 1, 2]) consider(coarse + d);
  if (!best) return null;
  const { a, u0, u1, v0, v1, filled } = best as Fit;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const back = (u: number, v: number): Point => ({ x: u * c - v * s, y: u * s + v * c });
  return { box: [back(u0, v0), back(u1, v0), back(u1, v1), back(u0, v1)], filled };
}

/**
 * The longest stretch along `along` where the blob is at least half as deep as its body, counting
 * only pixels whose other coordinate lies in [lo, hi]. One-pixel bins from `min`.
 */
function body(along: Float32Array, across: Float32Array, min: number, max: number, lo: number, hi: number): [number, number] {
  const bins = new Uint16Array(Math.max(1, Math.ceil(max - min) + 1));
  for (let i = 0; i < along.length; i++) if (across[i] >= lo && across[i] <= hi) bins[Math.floor(along[i] - min)]++;
  // The body's depth: well up among the bins that hold anything (what sticks out is shallower).
  const depths = Array.from(bins).filter((d) => d > 0).sort((p, q) => p - q);
  if (!depths.length) return [0, 0];
  const level = depths[Math.floor(depths.length * 0.8)] / 2;
  let start = 0;
  let len = 0;
  let runStart = 0;
  for (let i = 0; i <= bins.length; i++) {
    if (i < bins.length && bins[i] >= level) continue;
    if (i - runStart > len) {
      start = runStart;
      len = i - runStart;
    }
    runStart = i + 1;
  }
  return [min + start, min + start + len];
}

/**
 * Smallest-area rectangle around the given pixels, trying rotations up to
 * ±20°. Returns corners TL, TR, BR, BL (image coordinates, y down), with the
 * card's long side vertical (cards lying sideways come back as portrait).
 */
export function minAreaRect(points: number[], w: number): Quad {
  let best: { area: number; a: number; u0: number; u1: number; v0: number; v1: number } | null = null;
  for (let deg = -20; deg <= 20; deg += 0.5) {
    const a = (deg * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const i of points) {
      const x = (i % w) + 0.5;
      const y = Math.floor(i / w) + 0.5;
      const u = x * c + y * s;
      const v = -x * s + y * c;
      if (u < u0) u0 = u;
      if (u > u1) u1 = u;
      if (v < v0) v0 = v;
      if (v > v1) v1 = v;
    }
    // Pixel centres: widen by half a pixel on each side.
    const area = (u1 - u0 + 1) * (v1 - v0 + 1);
    if (!best || area < best.area) best = { area, a, u0: u0 - 0.5, u1: u1 + 0.5, v0: v0 - 0.5, v1: v1 + 0.5 };
  }
  const { a, u0, u1, v0, v1 } = best!;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const back = (u: number, v: number): Point => ({ x: u * c - v * s, y: u * s + v * c });
  return [back(u0, v0), back(u1, v0), back(u1, v1), back(u0, v1)];
}

/**
 * Marks pixels that don't look like the table. The background is modelled
 * from a ring around the frame as a smooth (quadratic) brightness surface, so
 * uneven lighting and vignetting don't read as "card".
 */
export function foregroundMask(frame: RGBAImage): { mask: Uint8Array; w: number; h: number; scale: number } {
  const scale = Math.min(1, WORK / Math.max(frame.width, frame.height));
  const w = Math.max(8, Math.round(frame.width * scale));
  const h = Math.max(8, Math.round(frame.height * scale));
  const { L, S } = smallLabSat(frame, w, h);

  const m = Math.max(2, Math.round(Math.min(w, h) * 0.07));
  const ringIdx: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= m && x < w - m && y >= m && y < h - m) continue;
      ringIdx.push(y * w + x);
    }
  }
  const surface = fitSurface(L, w, h, ringIdx);
  const resid = (i: number) => L[i] - surface[i];
  const madL = Math.max(3, median(ringIdx.map((i) => Math.abs(resid(i)))));
  const ringS = ringIdx.map((i) => S[i]);
  const bgS = median(ringS);
  const madS = Math.max(3, median(ringS.map((v) => Math.abs(v - bgS))));

  // Local detail: max-min luma in a 3x3 window.
  const detail = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let lo = 255;
      let hi = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const v = L[(y + dy) * w + x + dx];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      detail[y * w + x] = hi - lo;
    }
  }
  const ringDetail = ringIdx.map((i) => detail[i]);
  const bgDetail = median(ringDetail);
  const madDetail = Math.max(2, median(ringDetail.map((v) => Math.abs(v - bgDetail))));

  const raw = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const dl = Math.abs(resid(i)) / madL;
    const ds = (S[i] - bgS) / madS;
    const dd = (detail[i] - bgDetail) / madDetail;
    if (dl > 6 || ds > 6 || dd > 8) raw[i] = 1;
  }

  // Close (dilate then erode) to join the card's parts, then fill holes.
  const r = Math.max(1, Math.round(Math.min(w, h) * 0.012));
  const mask = erode(dilate(raw, w, h, r), w, h, r);
  fillHoles(mask, w, h);
  return { mask, w, h, scale };
}

/** Robust least-squares fit of a quadratic surface to L at the given pixels. */
function fitSurface(L: Float32Array, w: number, h: number, idx: number[]): Float32Array {
  // This runs on every camera frame: one basis array is reused, and the surface is summed in
  // place (in the same order as a reduce over the basis would, so the numbers are unchanged).
  const f = [1, 0, 0, 0, 0, 0];
  const basis = (x: number, y: number) => {
    const u = x / w - 0.5;
    const v = y / h - 0.5;
    f[1] = u;
    f[2] = v;
    f[3] = u * u;
    f[4] = v * v;
    f[5] = u * v;
    return f;
  };
  let coef = [median(idx.map((i) => L[i])), 0, 0, 0, 0, 0];
  const at = (x: number, y: number) => {
    basis(x, y);
    return 0 + f[0] * coef[0] + f[1] * coef[1] + f[2] * coef[2] + f[3] * coef[3] + f[4] * coef[4] + f[5] * coef[5];
  };
  let use = idx;
  for (let pass = 0; pass < 3; pass++) {
    const A = Array.from({ length: 6 }, () => new Array(6).fill(0));
    const B = new Array(6).fill(0);
    for (const i of use) {
      const x = i % w;
      basis(x, (i - x) / w);
      for (let a = 0; a < 6; a++) {
        B[a] += f[a] * L[i];
        for (let b = 0; b < 6; b++) A[a][b] += f[a] * f[b];
      }
    }
    const solved = solve6(A, B);
    if (!solved) break;
    coef = solved;
    const res = idx.map((i) => {
      const x = i % w;
      return Math.abs(L[i] - at(x, (i - x) / w));
    });
    const mad = Math.max(2, median(res));
    use = idx.filter((_, k) => res[k] < mad * 3);
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) out[y * w + x] = at(x, y);
  }
  return out;
}

function solve6(A: number[][], B: number[]): number[] | null {
  const n = B.length;
  const M = A.map((row, i) => [...row, B[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-9) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** Luma and a simple saturation (max-min channel), box-downscaled. */
function smallLabSat(img: RGBAImage, w: number, h: number): { L: Float32Array; S: Float32Array } {
  const L = new Float32Array(w * h);
  const S = new Float32Array(w * h);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      // Sample a sparse grid inside the cell; enough for a blob map.
      const stepY = Math.max(1, Math.floor((y1 - y0) / 3));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 3));
      for (let yy = y0; yy < y1; yy += stepY) {
        for (let xx = x0; xx < x1; xx += stepX) {
          const i = (yy * img.width + xx) * 4;
          r += img.data[i];
          g += img.data[i + 1];
          b += img.data[i + 2];
          n++;
        }
      }
      r /= n;
      g /= n;
      b /= n;
      L[y * w + x] = 0.299 * r + 0.587 * g + 0.114 * b;
      S[y * w + x] = Math.max(r, g, b) - Math.min(r, g, b);
    }
  }
  return { L, S };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  // A typed array sorts by number, several times faster than a comparison callback.
  const s = Float64Array.from(values).sort();
  return s[Math.floor(s.length / 2)];
}

export function dilate(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return morph(src, w, h, r, 1);
}

export function erode(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return morph(src, w, h, r, 0);
}

/** Separable square min/max filter. `target` is the value that spreads. */
function morph(src: Uint8Array, w: number, h: number, r: number, target: 0 | 1): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 1 - target;
      for (let dx = -r; dx <= r && v !== target; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < w && src[y * w + xx] === target) v = target;
      }
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 1 - target;
      for (let dy = -r; dy <= r && v !== target; dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < h && tmp[yy * w + x] === target) v = target;
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

/** Sets every 0-region not connected to the border to 1. */
export function fillHoles(mask: Uint8Array, w: number, h: number): void {
  const outside = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (i: number) => {
    if (!mask[i] && !outside[i]) {
      outside[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (y > 0) push(i - w);
    if (y < h - 1) push(i + w);
  }
  for (let i = 0; i < w * h; i++) if (!outside[i]) mask[i] = 1;
}

interface Blob {
  area: number;
  /** Pixel indices on the blob's outline. */
  boundary: number[];
  /** Every pixel of the blob. */
  pixels: number[];
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function components(mask: Uint8Array, w: number, h: number): Blob[] {
  const seen = new Uint8Array(w * h);
  const blobs: Blob[] = [];
  const stack: number[] = [];
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) continue;
    const blob: Blob = { area: 0, boundary: [], pixels: [], x0: w, y0: h, x1: 0, y1: 0 };
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w;
      const y = (i - x) / w;
      blob.area++;
      blob.pixels.push(i);
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w]) {
        blob.boundary.push(i);
      }
      if (x < blob.x0) blob.x0 = x;
      if (x > blob.x1) blob.x1 = x;
      if (y < blob.y0) blob.y0 = y;
      if (y > blob.y1) blob.y1 = y;
      const visit = (j: number) => {
        if (mask[j] && !seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      };
      if (x > 0) visit(i - 1);
      if (x < w - 1) visit(i + 1);
      if (y > 0) visit(i - w);
      if (y < h - 1) visit(i + w);
    }
    blobs.push(blob);
  }
  return blobs;
}
