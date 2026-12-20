/**
 * Fakes a phone photo of a binder page from Scryfall card scans, for page-eval.mts.
 *
 * There are no real binder-page photos to measure on yet, so this builds them: a pocket page laid
 * flat in a binder (9, 4 or 12 pockets), each card sitting a little crooked in its pocket, the
 * pocket plastic's haze and welded seams, the page's punched margin and the binder around it, then
 * photographed by hand: perspective from holding the phone at an angle, a turn, the page filling
 * 70-95% of the frame, uneven light, a colour cast, a glare band across the plastic, noise, blur
 * and JPEG, at what the phone uploads (3000 px on the long side). Some pockets are empty (the
 * page's backing, or a card's back through the plastic) and some cards are in sleeves.
 *
 * Measured pages are composed, not photographed: real photos differ (curled pages, reflections of
 * the room, sleeves that scatter light). See docs/scanner.md, "Binder pages".
 */
import sharp from "sharp";
import { applyHomography, solveHomography, type Quad } from "../../src/scanner/geometry";
import type { RGBAImage } from "../../src/scanner/image";

/** Pixels per millimetre on the flat page before it's "photographed". */
const PX = 10;
const CARD_W = 63;
const CARD_H = 88;

export interface ComposeOptions {
  cols: number;
  rows: number;
  /** Output frame (what the phone uploads). */
  width: number;
  height: number;
}

export interface Composed {
  jpeg: Buffer;
  /** Where each slot's card is in the frame (TL, TR, BR, BL), null for an empty pocket. Row by row. */
  quads: (Quad | null)[];
  /** How this page was made, for the report. */
  notes: string[];
}

type RGB = [number, number, number];

/** Cards (630x880 RGBA) or null (empty pocket) for each slot, row by row. */
export async function composePage(slots: (RGBAImage | null)[], o: ComposeOptions, r: () => number): Promise<Composed> {
  const notes: string[] = [];
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const between = (a: number, b: number) => a + r() * (b - a);

  // --- the flat page, in millimetres ------------------------------------------------------
  const seam = between(1.8, 3.5);
  const pocketW = between(65.5, 67.5);
  const pocketH = between(91, 93.5);
  const marginL = 17;
  const marginR = 6;
  const marginT = 7;
  const marginB = 7;
  const pageWmm = marginL + o.cols * pocketW + (o.cols + 1) * seam + marginR;
  const pageHmm = marginT + o.rows * pocketH + (o.rows + 1) * seam + marginB;
  const PW = Math.round(pageWmm * PX);
  const PH = Math.round(pageHmm * PX);
  const backingKind = pick(["black", "black", "dark", "blue", "light"] as const);
  const backing: RGB = backingKind === "black" ? [16, 16, 18] : backingKind === "dark" ? [45, 44, 48] : backingKind === "blue" ? [28, 36, 70] : [205, 203, 196];
  notes.push(`backing ${backingKind}`);
  const sleeves = r() < 0.3 ? pick(["clear", "black", "matte"] as const) : null;
  if (sleeves) notes.push(`${sleeves} sleeves`);
  const page = new Float32Array(PW * PH * 3);
  for (let i = 0; i < PW * PH; i++) {
    const n = (r() - 0.5) * 4;
    page[i * 3] = backing[0] + n;
    page[i * 3 + 1] = backing[1] + n;
    page[i * 3 + 2] = backing[2] + n;
  }
  const pocketX = (c: number) => marginL + seam + c * (pocketW + seam);
  const pocketY = (rr: number) => marginT + seam + rr * (pocketH + seam);

  // Cards in their pockets: a little off-centre and crooked. The quads are in page pixels.
  const pageQuads: (Quad | null)[] = [];
  for (let k = 0; k < o.cols * o.rows; k++) {
    const c = k % o.cols;
    const rr = Math.floor(k / o.cols);
    const card = slots[k];
    const sleeveRim = sleeves ? 1.5 : 0;
    const w = CARD_W + 2 * sleeveRim;
    const h = CARD_H + 2 * sleeveRim;
    const slackX = Math.max(0, pocketW - w);
    const slackY = Math.max(0, pocketH - h);
    const cx = pocketX(c) + w / 2 + r() * slackX;
    const cy = pocketY(rr) + h / 2 + r() * slackY;
    const th = ((r() - 0.5) * 2 * 1.3 * Math.PI) / 180;
    const corner = (dx: number, dy: number) => ({ x: (cx + dx * Math.cos(th) - dy * Math.sin(th)) * PX, y: (cy + dx * Math.sin(th) + dy * Math.cos(th)) * PX });
    if (!card) {
      // An empty pocket: the backing, or (one in four) the back of a card in the pocket behind.
      if (r() < 0.25) {
        drawCard(page, PW, PH, cardBack(), [corner(-CARD_W / 2, -CARD_H / 2), corner(CARD_W / 2, -CARD_H / 2), corner(CARD_W / 2, CARD_H / 2), corner(-CARD_W / 2, CARD_H / 2)]);
        notes.push("a card back");
      }
      pageQuads.push(null);
      continue;
    }
    if (sleeves) {
      const rim: RGB = sleeves === "black" ? [14, 14, 16] : sleeves === "matte" ? [60, 60, 66] : [0, 0, 0];
      const outer: Quad = [corner(-w / 2, -h / 2), corner(w / 2, -h / 2), corner(w / 2, h / 2), corner(-w / 2, h / 2)];
      if (sleeves !== "clear") fillQuad(page, PW, PH, outer, rim, 1);
      else fillQuad(page, PW, PH, outer, [235, 235, 240], 0.12);
    }
    const q: Quad = [corner(-CARD_W / 2, -CARD_H / 2), corner(CARD_W / 2, -CARD_H / 2), corner(CARD_W / 2, CARD_H / 2), corner(-CARD_W / 2, CARD_H / 2)];
    drawCard(page, PW, PH, card, q);
    if (sleeves === "matte") fillQuad(page, PW, PH, q, [200, 200, 205], 0.1);
    pageQuads.push(q);
  }

  // The pocket plastic: a faint haze over everything, a little different per pocket, and the welds.
  const haze = between(0.03, 0.08);
  for (let k = 0; k < o.cols * o.rows; k++) {
    const c = k % o.cols;
    const rr = Math.floor(k / o.cols);
    const x0 = pocketX(c) * PX;
    const y0 = pocketY(rr) * PX;
    const hz = haze * between(0.7, 1.3);
    fillQuad(page, PW, PH, [{ x: x0, y: y0 }, { x: x0 + pocketW * PX, y: y0 }, { x: x0 + pocketW * PX, y: y0 + pocketH * PX }, { x: x0, y: y0 + pocketH * PX }], [250, 250, 252], hz);
  }
  const weld = between(0.12, 0.3);
  for (let c = 0; c <= o.cols; c++) {
    const x = (marginL + c * (pocketW + seam)) * PX;
    fillRect(page, PW, PH, x, marginT * PX, seam * PX, (pageHmm - marginT - marginB) * PX, [230, 230, 235], weld);
    fillRect(page, PW, PH, x + (seam * PX) / 2 - 1, marginT * PX, 2, (pageHmm - marginT - marginB) * PX, [255, 255, 255], weld * 0.8);
  }
  for (let rr = 0; rr <= o.rows; rr++) {
    const y = (marginT + rr * (pocketH + seam)) * PX;
    fillRect(page, PW, PH, marginL * PX, y, (pageWmm - marginL - marginR) * PX, seam * PX, [230, 230, 235], weld);
    fillRect(page, PW, PH, marginL * PX, y + (seam * PX) / 2 - 1, (pageWmm - marginL - marginR) * PX, 2, [255, 255, 255], weld * 0.8);
  }
  // Punched holes in the margin.
  const binder: RGB = pick<RGB>([[22, 22, 26], [30, 32, 40], [60, 25, 25], [40, 40, 42]]);
  for (const f of [0.2, 0.5, 0.8]) fillCircle(page, PW, PH, 8 * PX, pageHmm * f * PX, 3 * PX, binder);

  // --- the photo -------------------------------------------------------------------------
  const W = o.width;
  const H = o.height;
  // Size: the page's pocket area fills 70-95% of the frame's narrower fit.
  const blockW = (pageWmm - marginL - marginR) * PX;
  const blockH = (pageHmm - marginT - marginB) * PX;
  const fill = between(0.72, 0.95);
  const scale = Math.min((W * fill) / blockW, (H * fill) / blockH);
  const th = ((r() - 0.5) * 2 * 7 * Math.PI) / 180;
  const ccx = W / 2 + (r() - 0.5) * W * 0.06;
  const ccy = H / 2 + (r() - 0.5) * H * 0.05;
  // The pocket area's centre, in page pixels.
  const pcx = (marginL + (pageWmm - marginL - marginR) / 2) * PX;
  const pcy = (marginT + (pageHmm - marginT - marginB) / 2) * PX;
  const pageCorners = [{ x: 0, y: 0 }, { x: PW, y: 0 }, { x: PW, y: PH }, { x: 0, y: PH }];
  // Keystone from the phone's angle: one side of the page further away (smaller) than the other.
  const keystone = between(0, 0.12);
  const side = pick(["top", "top", "bottom", "left", "right"] as const);
  notes.push(`tilt ${side} ${(keystone * 100).toFixed(0)}%, turn ${((th * 180) / Math.PI).toFixed(1)}°, fill ${(fill * 100).toFixed(0)}%`);
  const dst = pageCorners.map((p) => {
    let x = (p.x - pcx) * scale;
    let y = (p.y - pcy) * scale;
    const u = x / ((PW * scale) / 2);
    const v = y / ((PH * scale) / 2);
    if (side === "top") x *= 1 - keystone * (1 - v) / 2;
    if (side === "bottom") x *= 1 - keystone * (1 + v) / 2;
    if (side === "left") y *= 1 - keystone * (1 - u) / 2;
    if (side === "right") y *= 1 - keystone * (1 + u) / 2;
    const jx = (r() - 0.5) * 0.015 * W;
    const jy = (r() - 0.5) * 0.015 * W;
    return { x: ccx + x * Math.cos(th) - y * Math.sin(th) + jx, y: ccy + x * Math.sin(th) + y * Math.cos(th) + jy };
  }) as Quad;
  const toPage = solveHomography(dst, pageCorners as Quad);
  const toFrame = solveHomography(pageCorners as Quad, dst);
  const quads = pageQuads.map((q) => (q ? (q.map((p) => applyHomography(toFrame, p)) as Quad) : null));

  const out = new Uint8ClampedArray(W * H * 4);
  const gain = between(0.75, 1.1);
  const gx = between(-0.35, 0.35);
  const gy = between(-0.3, 0.3);
  const cast: RGB = [between(0.94, 1.06), 1, between(0.88, 1.06)];
  const noise = between(3, 10);
  const glare = r() < 0.75;
  const gAng = r() * Math.PI;
  const gOff = (r() - 0.5) * 0.6;
  const gWidth = between(0.04, 0.14);
  const gStrength = between(0.35, 0.85);
  if (glare) notes.push(`glare ${(gStrength * 100).toFixed(0)}%`);
  const diag = Math.hypot(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = applyHomography(toPage, { x: x + 0.5, y: y + 0.5 });
      const o4 = (y * W + x) * 4;
      let R: number;
      let G: number;
      let B: number;
      if (p.x >= 0 && p.y >= 0 && p.x < PW - 1 && p.y < PH - 1) {
        const x0 = Math.floor(p.x);
        const y0 = Math.floor(p.y);
        const fx = p.x - x0;
        const fy = p.y - y0;
        const i00 = (y0 * PW + x0) * 3;
        const i10 = i00 + 3;
        const i01 = i00 + PW * 3;
        const i11 = i01 + 3;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        R = page[i00] * w00 + page[i10] * w10 + page[i01] * w01 + page[i11] * w11;
        G = page[i00 + 1] * w00 + page[i10 + 1] * w10 + page[i01 + 1] * w01 + page[i11 + 1] * w11;
        B = page[i00 + 2] * w00 + page[i10 + 2] * w10 + page[i01 + 2] * w01 + page[i11 + 2] * w11;
      } else {
        const t = 6 * Math.sin(x * 0.07) * Math.sin(y * 0.05);
        R = binder[0] + t;
        G = binder[1] + t;
        B = binder[2] + t;
      }
      const l = gain * (1 + gx * (x / W - 0.5) + gy * (y / H - 0.5));
      R *= l * cast[0];
      G *= l * cast[1];
      B *= l * cast[2];
      if (glare) {
        const d = ((x - W / 2) * Math.cos(gAng) + (y - H / 2) * Math.sin(gAng)) / diag - gOff;
        const t = gStrength * Math.exp(-((d / gWidth) ** 2));
        R += (255 - R) * t;
        G += (255 - G) * t;
        B += (255 - B) * t;
      }
      const n = (r() - 0.5) * 2 * noise;
      out[o4] = R + n;
      out[o4 + 1] = G + n;
      out[o4 + 2] = B + n;
      out[o4 + 3] = 255;
    }
  }
  const blur = between(0.5, 1.3);
  const jpeg = await sharp(Buffer.from(out.buffer), { raw: { width: W, height: H, channels: 4 } })
    .blur(blur)
    .jpeg({ quality: Math.round(between(82, 92)) })
    .toBuffer();
  return { jpeg, quads, notes };
}

/** Draws a card image into the page at a quad (page pixels), with rounded corners. */
function drawCard(page: Float32Array, PW: number, PH: number, card: RGBAImage, q: Quad): void {
  const src: Quad = [{ x: 0, y: 0 }, { x: card.width, y: 0 }, { x: card.width, y: card.height }, { x: 0, y: card.height }];
  const h = solveHomography(q, src);
  const xs = q.map((p) => p.x);
  const ys = q.map((p) => p.y);
  const rad = card.width * 0.045;
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(PH, Math.ceil(Math.max(...ys))); y++) {
    for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(PW, Math.ceil(Math.max(...xs))); x++) {
      const p = applyHomography(h, { x: x + 0.5, y: y + 0.5 });
      if (p.x < 0 || p.y < 0 || p.x >= card.width || p.y >= card.height) continue;
      const qx = Math.min(p.x, card.width - p.x);
      const qy = Math.min(p.y, card.height - p.y);
      if (qx < rad && qy < rad && Math.hypot(rad - qx, rad - qy) > rad) continue;
      const j = (Math.floor(p.y) * card.width + Math.floor(p.x)) * 4;
      const i = (y * PW + x) * 3;
      page[i] = card.data[j];
      page[i + 1] = card.data[j + 1];
      page[i + 2] = card.data[j + 2];
    }
  }
}

function fillQuad(page: Float32Array, PW: number, PH: number, q: Quad, c: RGB, alpha: number): void {
  const unit: Quad = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const h = solveHomography(q, unit);
  const xs = q.map((p) => p.x);
  const ys = q.map((p) => p.y);
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(PH, Math.ceil(Math.max(...ys))); y++) {
    for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(PW, Math.ceil(Math.max(...xs))); x++) {
      const p = applyHomography(h, { x: x + 0.5, y: y + 0.5 });
      if (p.x < 0 || p.y < 0 || p.x > 1 || p.y > 1) continue;
      const i = (y * PW + x) * 3;
      for (let k = 0; k < 3; k++) page[i + k] = page[i + k] * (1 - alpha) + c[k] * alpha;
    }
  }
}

function fillRect(page: Float32Array, PW: number, PH: number, x0: number, y0: number, w: number, h: number, c: RGB, alpha: number): void {
  for (let y = Math.max(0, Math.round(y0)); y < Math.min(PH, Math.round(y0 + h)); y++) {
    for (let x = Math.max(0, Math.round(x0)); x < Math.min(PW, Math.round(x0 + w)); x++) {
      const i = (y * PW + x) * 3;
      for (let k = 0; k < 3; k++) page[i + k] = page[i + k] * (1 - alpha) + c[k] * alpha;
    }
  }
}

function fillCircle(page: Float32Array, PW: number, PH: number, cx: number, cy: number, rad: number, c: RGB): void {
  for (let y = Math.max(0, Math.floor(cy - rad)); y < Math.min(PH, Math.ceil(cy + rad)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rad)); x < Math.min(PW, Math.ceil(cx + rad)); x++) {
      if (Math.hypot(x - cx, y - cy) > rad) continue;
      const i = (y * PW + x) * 3;
      for (let k = 0; k < 3; k++) page[i + k] = c[k];
    }
  }
}

let back: RGBAImage | null = null;
/** A stand-in for a card's back (brown border, dark oval, swirls): enough to not be a card face. */
function cardBack(): RGBAImage {
  if (back) return back;
  const w = 630;
  const h = 880;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const u = (x - w / 2) / (w * 0.42);
      const v = (y - h / 2) / (h * 0.44);
      const inOval = u * u + v * v < 1;
      const swirl = Math.sin(x * 0.03 + Math.sin(y * 0.02) * 4) * 25;
      const c = inOval ? [70 + swirl, 45 + swirl * 0.6, 25] : [105 + swirl * 0.4, 72 + swirl * 0.3, 38];
      if (inOval && u * u + v * v < 0.35) c.splice(0, 3, 30 + swirl, 40 + swirl, 90 + swirl);
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  }
  return (back = { width: w, height: h, data });
}
