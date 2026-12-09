/**
 * Browser-side frame handling: grab video frames, find the card, and turn it
 * into a flattened JPEG for the server. Pure canvas, no dependencies.
 */
import { FOIL_FRAME_HEIGHT, FOIL_FRAME_WIDTH } from "@/scanner/foil";
import { CANON_HEIGHT, CANON_WIDTH, CARD_ASPECT, type CardDetection, detectCard, type Quad, warpQuad } from "@/scanner/geometry";
import { pHash } from "@/scanner/hash";
import { type Rect, type RGBAImage, toGray } from "@/scanner/image";
import { detectCardAnywhere } from "@/scanner/locate";

/** Height frames are shrunk to for the live edge search (fast enough at ~5 fps on a phone). */
export const WORK_HEIGHT = 480;

function canvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** Draws the current video frame at `scale` and returns its pixels. */
export function grabFrame(video: HTMLVideoElement, scale: number, reuse?: HTMLCanvasElement): { img: RGBAImage; canvas: HTMLCanvasElement } {
  const w = Math.max(1, Math.round(video.videoWidth * scale));
  const h = Math.max(1, Math.round(video.videoHeight * scale));
  const c = reuse && reuse.width === w && reuse.height === h ? reuse : canvas(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(video, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h);
  return { img: { width: w, height: h, data: data.data }, canvas: c };
}

export function scaleRect(r: Rect, s: number): Rect {
  return { x: r.x * s, y: r.y * s, width: r.width * s, height: r.height * s };
}

export function scaleQuad(q: Quad, s: number): Quad {
  return q.map((p) => ({ x: p.x * s, y: p.y * s })) as Quad;
}

/** Largest corner movement between two quads, as a fraction of the guide width. */
export function quadDrift(a: Quad, b: Quad, guideWidth: number): number {
  let d = 0;
  for (let i = 0; i < 4; i++) d = Math.max(d, Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y));
  return d / guideWidth;
}

/**
 * How far a quad's middle moved between two frames, as a fraction of the guide width. Unlike
 * quadDrift, it barely changes when the outline found switches between a card's edge and the frame
 * inside its border while the card lies still.
 */
export function centreDrift(a: Quad, b: Quad, guideWidth: number): number {
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < 4; i++) {
    dx += (a[i].x - b[i].x) / 4;
    dy += (a[i].y - b[i].y) / 4;
  }
  return Math.hypot(dx, dy) / guideWidth;
}

/** A quick fingerprint of the card in view, to avoid re-scanning the same card. */
export function quickHash(frame: RGBAImage, quad: Quad): string {
  return pHash(toGray(warpQuad(frame, quad, 63, 88)));
}

export function detect(frame: RGBAImage, guide: Rect): CardDetection {
  return detectCard(frame, guide);
}

/** Smallest card (height, as a fraction of the frame) worth reading when it isn't in the guide. */
const MIN_HELD_HEIGHT = 0.3;

/** How far a quad's shape is from a card's (0 = exactly 63:88). */
function shapeError(quad: Quad): number {
  const w = (Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y) + Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y)) / 2;
  const h = (Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y) + Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y)) / 2;
  return h > 0 ? Math.abs(w / h / CARD_ASPECT - 1) : Infinity;
}

/** Edges found near the guide are taken as they are when they make a card's shape this closely. */
const SHAPE_GOOD = 0.05;

/**
 * A card held by hand: its edges near the guide or, when they aren't there (held smaller, bigger
 * or off to one side), a whole card-shaped outline anywhere that is big enough to read. Without
 * either, the guide box itself (`usedGuide`).
 *
 * The edges near the guide can be something else's (the next card's edge, a note, a sleeve's rim
 * just beyond the card): when the shape they make is off, the whole outline is looked for too, and
 * wins if it is clearly more card-shaped.
 */
export function detectHeld(frame: RGBAImage, guide: Rect, near?: Quad | null): CardDetection {
  const det = detectCard(frame, guide);
  const off = det.usedGuide ? Infinity : shapeError(det.quad);
  if (off <= SHAPE_GOOD) return det;
  // With edges in hand, look afresh: `near` would lead straight back to the same ones.
  const any = det.usedGuide ? detectAnywhere(frame, near) : detectCardAnywhere(frame);
  if (!any || !goodFoilView(any.quad, frame.width, frame.height)) return det;
  const ys = any.quad.map((p) => p.y);
  if (Math.max(...ys) - Math.min(...ys) < frame.height * MIN_HELD_HEIGHT) return det;
  if (det.usedGuide) return any;
  // Two readings of a card that hasn't moved (a black border on a dark cloth can be read as the
  // card's edge or as the frame inside it): stay with the one taken last time, so the outline
  // doesn't jump between them from frame to frame.
  if (near) {
    const fromDet = quadDrift(near, det.quad, guide.width);
    const fromAny = quadDrift(near, any.quad, guide.width);
    if (Math.min(fromDet, fromAny) < STILL) return fromDet <= fromAny ? det : any;
  }
  return shapeError(any.quad) < off - 0.02 ? any : det;
}

/** Corners within this much of the guide's width of where they were: the card hasn't moved. */
const STILL = 0.03;

/**
 * The card whose inner frame `quad` is: grown by a border's width all round (a little more at the
 * bottom, where the collector line is). For a second look when the first found the picture but no
 * collector line: on a dark table a black border's inner edge is often what was found.
 */
export function growQuad(quad: Quad, side = 0.045, top = 0.035, bottom = 0.06): Quad {
  const mix = (a: { x: number; y: number }, b: { x: number; y: number }, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const [tl, tr, br, bl] = quad;
  const at = (across: number, down: number) => mix(mix(tl, tr, across), mix(bl, br, across), down);
  return [at(-side, -top), at(1 + side, -top), at(1 + side, 1 + bottom), at(-side, 1 + bottom)];
}

/**
 * Finds the card anywhere in the frame (tower mode: no guide, the card can be
 * small and off-centre). Looks around `near` first (where the card was last
 * frame), which is quicker; searches the whole frame when it isn't there.
 */
export function detectAnywhere(frame: RGBAImage, near?: Quad | null): CardDetection | null {
  if (near) {
    const xs = near.map((p) => p.x);
    const ys = near.map((p) => p.y);
    const guide = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    if (guide.width > 20 && guide.height > 20 && guide.height > guide.width) {
      const d = detectCard(frame, guide, { band: 0.08, nearest: true });
      if (!d.usedGuide && d.confidence >= 0.7) return d;
    }
  }
  return detectCardAnywhere(frame);
}

/**
 * A view worth giving the foil check: the whole card is in the frame, and the
 * outline is card-shaped. (A card cut off by the frame edge, or a rough box
 * around a tilted card, puts table or the wrong part of the card into the
 * view, and that reads as a colour change.)
 */
export function goodFoilView(quad: Quad, width: number, height: number, margin = 3): boolean {
  if (!quad.every((p) => p.x >= margin && p.y >= margin && p.x <= width - margin && p.y <= height - margin)) return false;
  const w = (Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y) + Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y)) / 2;
  const h = (Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y) + Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y)) / 2;
  return h > 0 && Math.abs(w / h / CARD_ASPECT - 1) <= 0.08;
}

/** A small flattened view of the card for the foil check (see scanner/foil.ts). */
export function foilView(frame: RGBAImage, quad: Quad): RGBAImage {
  return warpQuad(frame, quad, FOIL_FRAME_WIDTH, FOIL_FRAME_HEIGHT);
}

export function imageToBlob(img: RGBAImage, type = "image/jpeg", quality = 0.9): Promise<Blob> {
  const c = canvas(img.width, img.height);
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode image"))), type, quality));
}

/** The card in `quadAtWork` (work-scale coordinates), flattened from the video at full resolution. */
export function flattenCard(video: HTMLVideoElement, quadAtWork: Quad, workScale: number, reuse?: HTMLCanvasElement): { card: RGBAImage; canvas: HTMLCanvasElement } {
  const { img, canvas: c } = grabFrame(video, 1, reuse);
  return { card: warpQuad(img, scaleQuad(quadAtWork, 1 / workScale), CANON_WIDTH, CANON_HEIGHT), canvas: c };
}

/** A flattened card as the JPEG the server reads, and a preview address for it. */
export async function cardJpeg(card: RGBAImage): Promise<{ jpeg: Blob; preview: string }> {
  const jpeg = await imageToBlob(card, "image/jpeg", 0.92);
  return { jpeg, preview: URL.createObjectURL(jpeg) };
}

/** Full-resolution capture of the card in `quadAtWork` (given in work-scale coordinates). */
export async function captureCard(video: HTMLVideoElement, quadAtWork: Quad, workScale: number): Promise<{ jpeg: Blob; preview: string }> {
  return cardJpeg(flattenCard(video, quadAtWork, workScale).card);
}

/**
 * How crisp a flattened card's small print is: the average brightness step between neighbouring
 * pixels in the title and along the bottom lines. Used to pick the best of a few frames of one
 * card (a hand-held card is sharper in some than others); only comparable between frames of the
 * same card.
 */
export function sharpness(card: RGBAImage): number {
  const g = toGray(card);
  let sum = 0;
  let n = 0;
  for (const [y0, y1] of [
    [0.04, 0.11],
    [0.92, 0.985],
  ]) {
    const top = Math.floor(g.height * y0);
    const bottom = Math.floor(g.height * y1);
    const left = Math.floor(g.width * 0.06);
    const right = Math.floor(g.width * 0.94);
    for (let y = top; y < bottom; y += 2) {
      const row = y * g.width;
      for (let x = left; x < right; x++) {
        sum += Math.abs(g.data[row + x] - g.data[row + x - 1]);
        n++;
      }
    }
  }
  return n ? sum / n : 0;
}

/** Size of the whole-frame thumbnail used to tell whether the view has changed. */
const SCENE_W = 12;
const SCENE_H = 16;

/** A tiny brightness map of the whole frame, with its average taken out (so exposure shifts don't count). */
export function sceneThumb(frame: RGBAImage): Float32Array {
  const out = new Float32Array(SCENE_W * SCENE_H);
  let mean = 0;
  for (let gy = 0; gy < SCENE_H; gy++) {
    const y0 = Math.floor((gy * frame.height) / SCENE_H);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * frame.height) / SCENE_H));
    for (let gx = 0; gx < SCENE_W; gx++) {
      const x0 = Math.floor((gx * frame.width) / SCENE_W);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * frame.width) / SCENE_W));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y += 3) {
        for (let x = x0; x < x1; x += 3) {
          const i = (y * frame.width + x) * 4;
          sum += frame.data[i] * 0.299 + frame.data[i + 1] * 0.587 + frame.data[i + 2] * 0.114;
          n++;
        }
      }
      const v = sum / Math.max(1, n);
      out[gy * SCENE_W + gx] = v;
      mean += v;
    }
  }
  mean /= out.length;
  for (let i = 0; i < out.length; i++) out[i] -= mean;
  return out;
}

/** How different two views are: the average brightness difference of their thumbnails (0..255). */
export function sceneChange(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
}

/** Hosts cap request bodies (Vercel: 4.5 MB), so bigger photos are shrunk before they're sent. */
export const PHOTO_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A photo small enough to upload: as it is when it fits, otherwise redrawn at most 3000 px on its
 * long side (what the server scales it to anyway) as a JPEG.
 */
export async function photoForUpload(file: Blob, maxSide = 3000): Promise<Blob> {
  if (file.size <= PHOTO_UPLOAD_MAX_BYTES) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const c = canvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    for (const q of [0.9, 0.8, 0.7]) {
      const b = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", q));
      if (b && b.size <= PHOTO_UPLOAD_MAX_BYTES) return b;
    }
  } catch {
    // The browser can't decode it (unusual format): send the original and let the server say.
  }
  return file;
}
