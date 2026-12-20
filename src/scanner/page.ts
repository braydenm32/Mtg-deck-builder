/**
 * Finding every card on a binder page in one photo.
 *
 * A pocket page holds its cards in a regular grid (3x3 on a 9-pocket page, 4x3 on a 12-pocket one,
 * 2x2 in a small binder). Photographed by hand, the grid is seen at an angle: a homography maps the
 * page's grid of pockets onto the photo. The cards are found first, then the grid through them:
 *
 *   1. Shrink the photo and mark what is busy (text, art, frame lines): a card's face is busy, the
 *      page's backing and the seams between pockets are plain. Close small gaps and fill holes, so
 *      each card is one blob. (A black border is plain too, so a black-bordered card's blob is often
 *      the frame inside its border; that is fixed later.)
 *   2. Keep the card-shaped blobs about the size most of them are, and number them by row and
 *      column from where they sit.
 *   3. Fit the grid (a homography from pocket numbers to the photo) through their centres. Cards sit
 *      a little loosely in their pockets, but the centres of several put the grid where it is, and
 *      the grid says where the other pockets are (an empty pocket, or a card the glare washed out).
 *   4. Fit each card's edges near its blob (or its pocket) with detectCard().
 *
 * Fitting the grid straight to the photo's edges, or to how busy each pocket is, was tried first
 * and was much worse: the lines inside each card (border to frame, art box, text box) repeat at the
 * same pitch as the cards and pull such a fit off them.
 */
import { applyHomography, CANON_HEIGHT, CANON_WIDTH, CARD_ASPECT, type Homography, type Point, type Quad, solveHomography, warpQuad } from './geometry';
import { createGray, type GrayImage, type RGBAImage, otsuThreshold, resizeGray, toGray } from './image';
import { components, dilate, erode, fillHoles, minAreaRect } from './locate';

export interface PageLayout {
  cols: number;
  rows: number;
}

/** The pocket pages people use: 9-pocket (the usual), 12-pocket (4 across, 3 down) and 4-pocket. */
export const PAGE_LAYOUTS: Record<'9' | '12' | '4', PageLayout> = {
  '9': { cols: 3, rows: 3 },
  '12': { cols: 4, rows: 3 },
  '4': { cols: 2, rows: 2 },
};

export interface PageCell {
  row: number;
  col: number;
  /** The card's corners in the photo (TL, TR, BR, BL of the upright card). */
  quad: Quad;
  /** A card-shaped blob was found in this pocket. */
  seen: boolean;
  /** Its edges were found (not only where the blob or the grid put them). */
  fitted: boolean;
}

export interface PageGrid {
  cols: number;
  rows: number;
  /** The page's grid of pockets, outer corners, in the photo. */
  outline: Quad;
  /** Pockets in which a card-shaped blob was found. */
  seen: number;
  /** Cards lie sideways in the photo (the phone was turned the other way to the page). */
  sideways: boolean;
  cells: PageCell[];
}

/** Long side of the image the blobs are found on, for a page three cards across. */
const WORK = 900;
/** A card's half width and height as a share of its pocket's pitch, when only the pocket is known. */
const CARD_IN_POCKET = 0.455;
/** A pocket's width over its height (a 9-pocket page: about 66 x 91 mm pockets). */
const POCKET_ASPECT = 0.727;

interface Found {
  /** Centre and corners in working-image pixels; corners upright when the page is. */
  c: Point;
  q: Quad;
  w: number;
  h: number;
  area: number;
}

/**
 * Finds the grid of a `layout` page in the photo, and each card in it. Null when no page of cards
 * is there (fewer than three card-shaped blobs that fit a grid).
 */
export function findPageGrid(frame: RGBAImage, layout: PageLayout = PAGE_LAYOUTS['9']): PageGrid | null {
  // The same few hundred pixels to a card whatever the page: a 4-pocket page's cards are bigger in the photo.
  const scale = Math.min(1, (WORK * Math.max(layout.cols, layout.rows)) / 3 / Math.max(frame.width, frame.height));
  const w = Math.max(16, Math.round(frame.width * scale));
  const h = Math.max(16, Math.round(frame.height * scale));
  const gray = resizeGray(toGray(frame), w, h);
  const blobs = cardBlobs(gray);
  // At least three cards to fit the grid through (two on a 4-pocket page).
  const enough = Math.min(3, layout.cols * layout.rows - 2);
  if (blobs.length < enough) return null;

  // Which way round the page lies: a portrait page fills a portrait photo upright and lies sideways
  // in a landscape one; a page about as wide as it is tall (12 pockets) goes by its cards' shape.
  const pageAspect = (layout.cols * POCKET_ASPECT) / layout.rows;
  const sideways = Math.abs(Math.log(pageAspect)) < 0.2 ? median(blobs.map((b) => b.w / b.h)) > 1 : pageAspect < 1 !== w < h;
  const cols = sideways ? layout.rows : layout.cols;
  const rows = sideways ? layout.cols : layout.rows;
  const placed = numberBlobs(blobs, cols, rows, { x: w / 2, y: h / 2 });
  if (placed.length < enough) return null;
  const H = gridThrough(placed, cols, rows, sideways ? 1 / POCKET_ASPECT : POCKET_ASPECT);
  if (!H) return null;
  const outline = ([{ x: 0, y: 0 }, { x: cols, y: 0 }, { x: cols, y: rows }, { x: 0, y: rows }].map((p) => applyHomography(H, p)) as Quad);
  if (!sane(outline)) return null;
  // Every blob must sit in its own pocket of the fitted grid.
  const pitch = Math.hypot(outline[1].x - outline[0].x, outline[1].y - outline[0].y) / cols;
  const agree = placed.filter((p) => {
    const at = applyHomography(H, { x: p.col + 0.5, y: p.row + 0.5 });
    return Math.hypot(at.x - p.b.c.x, at.y - p.b.c.y) < pitch * 0.2;
  });
  if (agree.length < enough) return null;

  const up = (p: Point) => ({ x: p.x / scale, y: p.y / scale });
  const cells: PageCell[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const blob = agree.find((p) => p.row === r && p.col === c)?.b;
      // The card's outline as the grid has it (its size and the angle it's seen at), moved to where
      // the blob says the card is: a blob is often only the busy middle of a card.
      let guess = pocketCard(H, c, r);
      if (blob) {
        const at = centreOf(guess);
        guess = guess.map((p) => ({ x: p.x + blob.c.x - at.x, y: p.y + blob.c.y - at.y })) as Quad;
      }
      guess = guess.map(up) as Quad;
      const refined = refineCard(frame, guess);
      // Upright corner order for the flattened card; reading turns it the right way up if needed.
      const q = refined.quad;
      const quad = sideways ? ([q[3], q[0], q[1], q[2]] as Quad) : q;
      // Row and column as the page is read (sideways: the photo's columns are the page's rows).
      const [row, col] = sideways ? [c, rows - 1 - r] : [r, c];
      cells.push({ row, col, quad, seen: !!blob, fitted: refined.fitted });
    }
  }
  cells.sort((a, b) => a.row - b.row || a.col - b.col);
  return { cols: layout.cols, rows: layout.rows, outline: outline.map(up) as Quad, seen: agree.length, sideways, cells };
}

/** Each card on the page, flattened to the size the reader works on. */
export function flattenCells(frame: RGBAImage, grid: PageGrid): RGBAImage[] {
  return grid.cells.map((c) => warpQuad(frame, c.quad, CANON_WIDTH, CANON_HEIGHT));
}

/**
 * The card whose inner frame `quad` may be: grown by a black border's width all round (a little more
 * at the bottom, where the collector line is). The same as the camera's second look (growQuad).
 */
export function growCard(quad: Quad, side = 0.045, top = 0.035, bottom = 0.06): Quad {
  const mix = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const [tl, tr, br, bl] = quad;
  const at = (across: number, down: number) => mix(mix(tl, tr, across), mix(bl, br, across), down);
  return [at(-side, -top), at(1 + side, -top), at(1 + side, 1 + bottom), at(-side, 1 + bottom)];
}

// ------------------------------------------------------------------------------------------
// Card blobs

/** Busy pixels joined into one blob per card; card-shaped ones about the common size. */
function cardBlobs(photo: GrayImage): Found[] {
  const gray = lessGlare(photo);
  const { width: w, height: h } = gray;
  // Local detail: the brightness range in a 3x3 window.
  const detail = createGray(w, h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let lo = 255;
      let hi = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const v = gray.data[(y + dy) * w + x + dx];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      detail.data[y * w + x] = hi - lo;
    }
  }
  const t = Math.min(40, Math.max(12, otsuThreshold(detail)));
  // How much of the neighbourhood is busy: text and art are, a seam or a lone edge is a thin line
  // and isn't, so cards come out as solid cores and the seams between them drop away.
  // The working image is sized so a card is a few hundred pixels: these sizes are in those pixels.
  const unit = 1;
  const busy = createGray(w, h);
  for (let i = 0; i < w * h; i++) busy.data[i] = detail.data[i] > t ? 255 : 0;
  const density = blur(busy, Math.max(2, Math.round(6 * unit)), 1);
  let mask: Uint8Array = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = density[i] > 255 * 0.3 ? 1 : 0;
  // Join a card's busy parts (art box, text box, title), fill what they enclose, then cut thin
  // bridges (glare streaks, a card touching its neighbour's corner).
  const r = Math.max(2, Math.round(4 * unit));
  mask = erode(dilate(mask, w, h, r), w, h, r);
  fillHoles(mask, w, h);
  const cut = Math.max(3, Math.round(7 * unit));
  mask = dilate(erode(mask, w, h, cut), w, h, cut);
  const shaped: Found[] = [];
  for (const blob of components(mask, w, h)) {
    if (blob.area < w * h * 0.004) continue;
    const q = minAreaRect(blob.boundary, w);
    const bw = (Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y) + Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y)) / 2;
    const bh = (Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y) + Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y)) / 2;
    const aspect = Math.min(bw, bh) / Math.max(bw, bh);
    if (Math.abs(aspect - CARD_ASPECT) > 0.12) continue;
    if (blob.area / (bw * bh) < 0.75) continue;
    shaped.push({ c: { x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4, y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4 }, q, w: bw, h: bh, area: blob.area });
  }
  if (!shaped.length) return [];
  // The size most cards are; a pair of cards merged by glare, or a fragment, is left out.
  const typical = median(shaped.map((b) => b.area));
  return shaped.filter((b) => b.area > typical * 0.5 && b.area < typical * 1.6);
}

/**
 * Numbers each blob by column and row. Centres are turned so the rows run level, then grouped:
 * a new column starts where the gap to the next centre is more than half a card's pitch.
 */
function numberBlobs(blobs: Found[], cols: number, rows: number, centre: Point): { b: Found; col: number; row: number }[] {
  // The page's turn: the average direction of the blobs' top edges.
  const angle = Math.atan2(
    blobs.reduce((s, b) => s + (b.q[1].y - b.q[0].y), 0),
    blobs.reduce((s, b) => s + (b.q[1].x - b.q[0].x), 0),
  );
  const ca = Math.cos(-angle);
  const sa = Math.sin(-angle);
  const pts = blobs.map((b) => ({ b, x: b.c.x * ca - b.c.y * sa, y: b.c.x * sa + b.c.y * ca }));
  const pitchX = median(blobs.map((b) => b.w)) * 1.1;
  const pitchY = median(blobs.map((b) => b.h)) * 1.08;
  const mid = { x: centre.x * ca - centre.y * sa, y: centre.x * sa + centre.y * ca };
  const index = (vals: number[], pitch: number, n: number, middle: number): number[] | null => {
    // Group positions into columns (or rows): a new one starts after a gap of more than half a pitch.
    const order = vals.map((v, i) => ({ v, i })).sort((p, q) => p.v - q.v);
    const groups: { at: number; members: number[] }[] = [];
    for (const { v, i } of order) {
      const last = groups[groups.length - 1];
      if (last && v - last.at < pitch * 0.5) {
        last.members.push(i);
        last.at = (last.at * (last.members.length - 1) + v) / last.members.length;
      } else groups.push({ at: v, members: [i] });
    }
    // More groups than the page has: drop the thinnest at either end (a stray blob off the page).
    while (groups.length > n) {
      if (groups[0].members.length <= groups[groups.length - 1].members.length) groups.shift();
      else groups.pop();
    }
    const first = groups[0].at;
    const steps = groups.map((g) => Math.round((g.at - first) / pitch));
    const span = steps[steps.length - 1];
    if (span > n - 1) return null;
    // Missing columns (or rows) at the ends (empty pockets, or cards too washed out to see): the page
    // is taken to sit as near the middle of the photo as it can.
    let shift = 0;
    for (let k = 1; k <= n - 1 - span; k++) {
      const centreAt = (sh: number) => first + ((n - 1) / 2 - sh) * pitch;
      if (Math.abs(centreAt(k) - middle) < Math.abs(centreAt(shift) - middle)) shift = k;
    }
    const out = new Array<number>(vals.length).fill(-1);
    groups.forEach((g, k) => g.members.forEach((i) => (out[i] = steps[k] + shift)));
    return out;
  };
  const ci = index(pts.map((p) => p.x), pitchX, cols, mid.x);
  const ri = index(pts.map((p) => p.y), pitchY, rows, mid.y);
  if (!ci || !ri) return [];
  const taken = new Map<string, { b: Found; col: number; row: number }>();
  pts.forEach((p, i) => {
    if (ci[i] < 0 || ri[i] < 0) return;
    const key = `${ri[i]},${ci[i]}`;
    const cur = taken.get(key);
    if (!cur || p.b.area > cur.b.area) taken.set(key, { b: p.b, col: ci[i], row: ri[i] });
  });
  return [...taken.values()];
}

/** The grid through the numbered blobs' centres (a homography from 4 or more, else a turn and scale from fewer). */
function gridThrough(placed: { b: Found; col: number; row: number }[], cols: number, rows: number, aspect: number): Homography | null {
  const from = placed.map((p) => ({ x: p.col + 0.5, y: p.row + 0.5 }));
  const to = placed.map((p) => p.b.c);
  const spread = new Set(placed.map((p) => p.col)).size > 1 && new Set(placed.map((p) => p.row)).size > 1;
  const similar = similarGrid();
  if (placed.length >= 4 && spread) {
    // The angle the photo was taken at, when the cards show it; a homography through cards that are
    // nearly in a line can fold, so it must stay close to the plain turned-and-scaled grid.
    const H = fitHomography(from, to);
    if (H && similar) {
      const corners = [{ x: 0, y: 0 }, { x: cols, y: 0 }, { x: cols, y: rows }, { x: 0, y: rows }];
      const size = Math.hypot(cols, rows) * scaleOf(similar);
      const near = corners.every((p) => {
        const a = applyHomography(H, p);
        const b = applyHomography(similar, p);
        return Math.hypot(a.x - b.x, a.y - b.y) < size * 0.15;
      });
      if (near) return H;
    }
  }
  return similar;

  function similarGrid(): Homography | null {
  // Too few to see the angle the photo was taken at: a turned, scaled grid through the centres
  // (a pocket's width over its height in the photo: `aspect`), or from one card's own size and turn.
  const ASPECT = aspect;
  const wz = from.map((p) => ({ x: p.x * ASPECT, y: p.y }));
  const mw = { x: avg(wz.map((p) => p.x)), y: avg(wz.map((p) => p.y)) };
  const mz = { x: avg(to.map((p) => p.x)), y: avg(to.map((p) => p.y)) };
  let re = 0;
  let im = 0;
  let norm = 0;
  wz.forEach((p, i) => {
    const dw = { x: p.x - mw.x, y: p.y - mw.y };
    const dz = { x: to[i].x - mz.x, y: to[i].y - mz.y };
    re += dz.x * dw.x + dz.y * dw.y;
    im += dz.y * dw.x - dz.x * dw.y;
    norm += dw.x * dw.x + dw.y * dw.y;
  });
  let a: Point;
  if (norm > 0) a = { x: re / norm, y: im / norm };
  else {
    // One card: its own turn, and a pocket a little bigger than it.
    const b = placed[0].b;
    const k = b.h / (2 * CARD_IN_POCKET);
    const len = Math.hypot(b.q[1].x - b.q[0].x, b.q[1].y - b.q[0].y) || 1;
    a = { x: (k * (b.q[1].x - b.q[0].x)) / len, y: (k * (b.q[1].y - b.q[0].y)) / len };
  }
  const at = (u: number, v: number) => {
    const x = u * ASPECT - mw.x;
    const y = v - mw.y;
    return { x: mz.x + a.x * x - a.y * y, y: mz.y + a.y * x + a.x * y };
  };
  return solveHomography([{ x: 0, y: 0 }, { x: cols, y: 0 }, { x: cols, y: rows }, { x: 0, y: rows }], [at(0, 0), at(cols, 0), at(cols, rows), at(0, rows)]);
  }
}

/** Photo pixels per grid unit across, near the grid's origin. */
function scaleOf(H: Homography): number {
  const a = applyHomography(H, { x: 0, y: 0 });
  const b = applyHomography(H, { x: 1, y: 0 });
  return Math.hypot(b.x - a.x, b.y - a.y);
}

const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);

/** Where a card would be in pocket (r, c): the middle of it, at a card's usual size. */
function pocketCard(H: Homography, c: number, r: number): Quad {
  const m = 0.5 - CARD_IN_POCKET;
  return [
    applyHomography(H, { x: c + m, y: r + m }),
    applyHomography(H, { x: c + 1 - m, y: r + m }),
    applyHomography(H, { x: c + 1 - m, y: r + 1 - m }),
    applyHomography(H, { x: c + m, y: r + 1 - m }),
  ];
}

// ------------------------------------------------------------------------------------------
// One card's edges

/** Padding around a card when it's flattened to look for its own edges (share of its size). */
const PAD = 0.08;
/** How far each edge may be from where it was expected, and how far the card's size may be off (shares of its size). */
const SHIFT = 0.02;
const SIZE = 0.02;

/**
 * The card's own edges near `guess`: the region around it is flattened (so the card is upright and
 * its expected size), and the two upright edges are found together, then the two level ones, as the
 * pair of straight lines, a card's width (height) apart give or take a little, whose weaker line is
 * strongest. Both at the same small turn (a card a little crooked in its pocket). Taking the pair,
 * and holding them to a card's size, is what keeps the fit off the lines inside the card (border to
 * frame) and the pocket's seams outside it.
 */
function refineCard(frame: RGBAImage, guess: Quad): { quad: Quad; fitted: boolean } {
  if (!sane(guess)) return { quad: guess, fitted: false };
  const W = 360;
  const Hh = Math.round((W * CANON_HEIGHT) / CANON_WIDTH);
  const px = W * PAD;
  const py = Hh * PAD;
  const pw = Math.round(W + 2 * px);
  const ph = Math.round(Hh + 2 * py);
  const inner: Quad = [{ x: px, y: py }, { x: px + W, y: py }, { x: px + W, y: py + Hh }, { x: px, y: py + Hh }];
  const toFrame = solveHomography(inner, guess);
  const padded = [{ x: 0, y: 0 }, { x: pw, y: 0 }, { x: pw, y: ph }, { x: 0, y: ph }].map((p) => applyHomography(toFrame, p)) as Quad;
  let cell: RGBAImage;
  try {
    cell = warpQuad(frame, padded, pw, ph);
  } catch {
    return { quad: guess, fitted: false };
  }
  const g = blur(toGray(cell), 1, 1);
  const gx = (x: number, y: number) => Math.abs(g[y * pw + x + 1] - g[y * pw + x - 1]);
  const gy = (x: number, y: number) => Math.abs(g[(y + 1) * pw + x] - g[(y - 1) * pw + x]);
  const SLOPES = [-0.03, -0.0225, -0.015, -0.0075, 0, 0.0075, 0.015, 0.0225, 0.03];
  /** Mean step strength along the line at `pos` (across) with `slope`, for one side. */
  const along = (vertical: boolean, pos: number, slope: number): number => {
    let sum = 0;
    let n = 0;
    const len = vertical ? Hh : W;
    const start = vertical ? py : px;
    const mid = start + len / 2;
    for (let t = start + len * 0.12; t < start + len * 0.88; t += 3) {
      const c = Math.round(pos + slope * (t - mid));
      const tt = Math.round(t);
      if (vertical) {
        if (c < 1 || c >= pw - 1) continue;
        sum += gx(c, tt);
      } else {
        if (c < 1 || c >= ph - 1) continue;
        sum += gy(tt, c);
      }
      n++;
    }
    return n ? sum / n : 0;
  };
  /** The best pair of lines across one direction for a slope: lo near `a`, hi near `b`, `size` apart. */
  const pair = (vertical: boolean, a: number, b: number, size: number, slope: number) => {
    const reach = Math.round(size * SHIFT);
    const lo = new Float32Array(2 * reach + 1);
    const hi = new Float32Array(2 * reach + 1);
    for (let k = -reach; k <= reach; k++) {
      lo[k + reach] = along(vertical, a + k, slope);
      hi[k + reach] = along(vertical, b + k, slope);
    }
    let best = { score: -1, lo: a, hi: b, weak: 0 };
    const slack = size * SIZE;
    for (let i = -reach; i <= reach; i++) {
      for (let j = -reach; j <= reach; j++) {
        if (Math.abs(j - i) > slack) continue;
        const weak = Math.min(lo[i + reach], hi[j + reach]);
        const score = weak + 0.1 * (lo[i + reach] + hi[j + reach]);
        if (score > best.score) best = { score, lo: a + i, hi: b + j, weak };
      }
    }
    return best;
  };
  let best: { score: number; slope: number; l: number; r: number; t: number; b: number; weak: number } | null = null;
  for (const slope of SLOPES) {
    const v = pair(true, px, px + W, W, slope);
    const h = pair(false, py, py + Hh, Hh, -slope);
    const score = Math.min(v.weak, h.weak) + 0.1 * (v.score + h.score);
    if (!best || score > best.score) best = { score, slope, l: v.lo, r: v.hi, t: h.lo, b: h.hi, weak: Math.min(v.weak, h.weak) };
  }
  if (!best || best.weak < 30) return { quad: guess, fitted: false };
  // Corners where the lines cross: x = pos + slope (y - midY), y = pos - slope (x - midX).
  const midY = py + Hh / 2;
  const midX = px + W / 2;
  const cross = (xPos: number, yPos: number) => {
    let x = xPos;
    let y = yPos;
    for (let k = 0; k < 3; k++) {
      x = xPos + best!.slope * (y - midY);
      y = yPos - best!.slope * (x - midX);
    }
    return applyHomography(toFrame, { x, y });
  };
  return { quad: [cross(best.l, best.t), cross(best.r, best.t), cross(best.r, best.b), cross(best.l, best.b)], fitted: true };
}

// ------------------------------------------------------------------------------------------
// Helpers

/**
 * Takes out glare: a sheen on the plastic adds white over everything under it, which leaves dark
 * things lighter and every brightness step smaller. Every neighbourhood of a page has something
 * dark in it (text, a black border, the backing between cards), so the darkest level nearby says
 * how much white was added, and taking it off and stretching the rest back restores the contrast.
 */
/** The most white glare is taken to add: beyond it, a light page backing would be stretched into noise. */
const GLARE_MAX = 150;

function lessGlare(img: GrayImage): GrayImage {
  const { width: w, height: h } = img;
  const R = Math.max(4, Math.round(Math.max(w, h) / 30));
  // Darkest level nearby (a separable minimum filter), then smoothed so it follows the glare's soft edges.
  const tmp = new Uint8ClampedArray(w * h);
  const lo = createGray(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 255;
      for (let k = Math.max(0, x - R); k <= Math.min(w - 1, x + R); k += 2) m = Math.min(m, img.data[y * w + k]);
      tmp[y * w + x] = m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let m = 255;
      for (let k = Math.max(0, y - R); k <= Math.min(h - 1, y + R); k += 2) m = Math.min(m, tmp[k * w + x]);
      lo.data[y * w + x] = m;
    }
  }
  const veil = blur(lo, R, 2);
  const out = createGray(w, h);
  for (let i = 0; i < w * h; i++) {
    const m = Math.min(GLARE_MAX, veil[i]);
    out.data[i] = ((img.data[i] - m) * 255) / (255 - m);
  }
  return out;
}

/** Box blur, `passes` times (separable, edges averaged over what's inside). */
function blur(img: GrayImage, radius: number, passes: number): Float32Array {
  const { width: w, height: h } = img;
  let a = Float32Array.from(img.data);
  let b = new Float32Array(w * h);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      let s = 0;
      let n = 0;
      for (let x = -radius; x < w + radius; x++) {
        if (x + radius < w) {
          s += a[y * w + x + radius];
          n++;
        }
        if (x - radius - 1 >= 0) {
          s -= a[y * w + x - radius - 1];
          n--;
        }
        if (x >= 0 && x < w) b[y * w + x] = s / n;
      }
    }
    [a, b] = [b, a];
    for (let x = 0; x < w; x++) {
      let s = 0;
      let n = 0;
      for (let y = -radius; y < h + radius; y++) {
        if (y + radius < h) {
          s += a[(y + radius) * w + x];
          n++;
        }
        if (y - radius - 1 >= 0) {
          s -= a[(y - radius - 1) * w + x];
          n--;
        }
        if (y >= 0 && y < h) b[y * w + x] = s / n;
      }
    }
    [a, b] = [b, a];
  }
  return a;
}

function centreOf(q: Quad): Point {
  return { x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4, y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4 };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

/** A convex quad with no side folded over. */
function sane(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1) return false;
    const s = Math.sign(cross);
    if (sign && s !== sign) return false;
    sign = s;
  }
  return true;
}


/** Least-squares homography taking each `from` point to its `to` point (4 or more pairs). */
function fitHomography(from: Point[], to: Point[]): Homography | null {
  const A = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const B = new Array(8).fill(0);
  for (let i = 0; i < from.length; i++) {
    const { x: u, y: v } = from[i];
    const { x, y } = to[i];
    for (const [row, rhs] of [
      [[u, v, 1, 0, 0, 0, -u * x, -v * x], x],
      [[0, 0, 0, u, v, 1, -u * y, -v * y], y],
    ] as [number[], number][]) {
      for (let a = 0; a < 8; a++) {
        B[a] += row[a] * rhs;
        for (let b = 0; b < 8; b++) A[a][b] += row[a] * row[b];
      }
    }
  }
  const M = A.map((row, i) => [...row, B[i]]);
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= 8; j++) M[r][j] -= k * M[c][j];
    }
  }
  return [...M.map((row, i) => row[8] / row[i]), 1];
}


/** For tuning (scripts/scanner/page-draw.mts): the card-shaped blobs, in photo pixels. */
export function pageBlobs(frame: RGBAImage): Quad[] {
  const scale = Math.min(1, WORK / Math.max(frame.width, frame.height));
  const gray = resizeGray(toGray(frame), Math.max(16, Math.round(frame.width * scale)), Math.max(16, Math.round(frame.height * scale)));
  return cardBlobs(gray).map((b) => b.q.map((p) => ({ x: p.x / scale, y: p.y / scale })) as Quad);
}
