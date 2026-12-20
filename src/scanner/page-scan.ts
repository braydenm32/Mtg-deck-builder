/**
 * Reading a whole binder page: find the grid of pockets (page.ts), flatten each card, and read it
 * with the same recogniser a single card goes through (identifyCard, unchanged). Each pocket comes
 * back as one of:
 *
 *   sure     the recogniser would add it without asking ("matched"): ticked.
 *   guessed  the card is certain but not its printing (the collector line was too small or too
 *            glared to read, and same-art reprints look alike): ticked as "printing guessed",
 *            saved as a guessed printing, which Correct a copy can fix later.
 *   ask      anything else with something in it: the review sheet asks, as for a single card.
 *   empty    nothing card-like in the pocket: left out.
 *
 * Nothing here adds a card; the page shows every pocket for a check first.
 */
import { frontFace } from '@/lib/cards/normalize';
import { CANON_HEIGHT, CANON_WIDTH, type Quad } from './geometry';
import { type RecognizerDeps, type ScanResult, identifyCard } from './identify';
import type { Printing } from './lookup';
import { type GrayImage, type RGBAImage, resizeGray, toGray } from './image';
import { findPageGrid, flattenCells, PAGE_LAYOUTS, type PageGrid, type PageLayout } from './page';

export type PocketState = 'sure' | 'guessed' | 'ask' | 'empty';

export interface PocketResult {
  row: number;
  col: number;
  quad: Quad;
  state: PocketState;
  /** Why it asks or guesses: "printing", "language", "card" (not sure which card), "unread". */
  why?: 'printing' | 'language' | 'card' | 'unread';
  /** How much detail the flattened pocket holds (an empty one is plain). */
  detail: number;
  scan?: ScanResult;
  /** The flattened card, for its picture in the review grid. */
  card: RGBAImage;
}

export interface PageScanResult {
  grid: PageGrid | null;
  cells: PocketResult[];
  timingsMs: Record<string, number>;
}

/** One pocket as /api/scan/page answers it: the card's picture as a small JPEG instead of its pixels. */
export interface PocketAnswer {
  row: number;
  col: number;
  state: PocketState;
  why?: PocketResult['why'];
  scan?: ScanResult;
  /** A data: URL of the flattened card, for the review grid. */
  preview?: string;
}

/** What /api/scan/page answers: `found` false when no grid of cards could be seen in the photo. */
export interface PageAnswer {
  found: boolean;
  cols: number;
  rows: number;
  pockets: PocketAnswer[];
  timingsMs: Record<string, number>;
}

/**
 * Below this much detail a pocket is empty: the page's backing, or a card's back through it, is
 * plain next to any card's face (text, art, frame lines). Measured on composed pages: card faces
 * from about 9 up, even under heavy glare; empty pockets and card backs under 4.
 */
export const EMPTY_DETAIL = 5;

export async function scanPage(frame: RGBAImage, deps: RecognizerDeps, layout: PageLayout = PAGE_LAYOUTS['9']): Promise<PageScanResult> {
  const t0 = now();
  const grid = findPageGrid(frame, layout);
  const timingsMs: Record<string, number> = { grid: now() - t0 };
  if (!grid) return { grid: null, cells: [], timingsMs };
  const t1 = now();
  const cards = flattenCells(frame, grid);
  timingsMs.flatten = now() - t1;
  const t2 = now();
  const cells: PocketResult[] = [];
  // One at a time: the reader has one text worker, and the picture network is plain JavaScript.
  for (const [i, cell] of grid.cells.entries()) {
    const card = cards[i];
    const detail = detailOf(card);
    const base = { row: cell.row, col: cell.col, quad: cell.quad, detail, card };
    if (detail < EMPTY_DETAIL) {
      cells.push({ ...base, state: 'empty' });
      continue;
    }
    const scan = await identifyCard(card, deps);
    cells.push({ ...base, scan, ...pocketState(scan) });
  }
  timingsMs.read = now() - t2;
  return { grid, cells: upright(cells, grid), timingsMs };
}

/**
 * The grid alone can't tell a page from the same page upside down (or turned a quarter turn one way
 * from the other), but the reader can: it turns each card it finds upside down. When most cards were,
 * the page was, so its pockets are numbered from the other corner. Each upside-down card's picture
 * is turned for the review grid either way.
 */
export function upright(cells: PocketResult[], grid: Pick<PageGrid, 'cols' | 'rows'>): PocketResult[] {
  const read = cells.filter((c) => c.scan?.best);
  const flipped = read.filter((c) => c.scan!.read.upsideDown).length;
  const page = read.length > 0 && flipped * 2 > read.length;
  return cells
    .map((c) => ({
      ...c,
      ...(page ? { row: grid.rows - 1 - c.row, col: grid.cols - 1 - c.col } : {}),
      card: (c.scan ? c.scan.read.upsideDown : page) ? turned(c.card) : c.card,
    }))
    .sort((a, b) => a.row - b.row || a.col - b.col);
}

function turned(img: RGBAImage): RGBAImage {
  const out = new Uint8ClampedArray(img.data.length);
  const px = img.width * img.height;
  for (let i = 0; i < px; i++) out.set(img.data.subarray(i * 4, i * 4 + 4), (px - 1 - i) * 4);
  return { width: img.width, height: img.height, data: out };
}

/** What a pocket's reading means for the page (see the top of this file). */
export function pocketState(scan: ScanResult): { state: PocketState; why?: PocketResult['why'] } {
  const best = scan.best?.printing;
  if (scan.status === 'matched' && best && scan.lang) return lookAlikeTwin(scan) || weakPrinting(scan) ? { state: 'guessed', why: 'printing' } : { state: 'sure' };
  if (!best || scan.status === 'not-found') return { state: 'ask', why: 'unread' };
  // The card is certain when the recogniser confirmed its name (picture backed by the collector
  // line, the title, or a very clear picture) and the picture itself is sure of the same card.
  const confirmed = (scan.name?.score ?? 0) >= 1 && !!scan.art?.sure && frontFace(scan.art.name) === frontFace(best.name);
  if (!confirmed) return { state: 'ask', why: 'card' };
  if (!scan.lang) return { state: 'ask', why: 'language' };
  return { state: 'guessed', why: 'printing' };
}

/**
 * Another printing of the card with the same picture and the same collector number: a prerelease
 * promo ("182s"), a The List copy ("MOC-372"), a promo pack card ("144p"). What tells them apart is a
 * date stamp, a small mark or a star, which a card in a page photo is too small to show, so such a
 * card's printing is a guess however well the rest reads.
 */
export function lookAlikeTwin(scan: ScanResult): boolean {
  const best = scan.best;
  if (!best) return false;
  const digits = (n: string) => n.replace(/^[a-z0-9]+-/i, '').replace(/[^0-9]/g, '');
  // The List names its copies "<set>-<number>" after the card they copy, picture and all.
  const listed = (a: Printing, b: Printing) => a.collectorNumber.toLowerCase() === `${b.set}-${b.collectorNumber}`.toLowerCase();
  const number = digits(best.printing.collectorNumber);
  const sim = best.artSimilarity;
  return scan.candidates.some(
    (c) =>
      c.printing.scryfallId !== best.printing.scryfallId &&
      (listed(c.printing, best.printing) ||
        listed(best.printing, c.printing) ||
        (digits(c.printing.collectorNumber) === number && (sim === undefined || c.artSimilarity === undefined || c.artSimilarity >= sim - 0.06))),
  );
}

/** Below this, the picture alone doesn't pick a printing among a card's printings (measured on composed pages). */
const CLEAR_PICTURE = 0.6;

/**
 * The printing rests on a so-so picture match alone: the collector line didn't back it (too small to
 * read in a page photo) and the card has other printings in the running. On composed pages, every
 * wrong printing the recogniser was sure of came this way (a reprint's new frame, a showcase twin).
 */
export function weakPrinting(scan: ScanResult): boolean {
  const best = scan.best;
  if (!best || best.collectorScore >= 0.5 || (scan.art?.similarity ?? 0) >= CLEAR_PICTURE) return false;
  return scan.candidates.some((c) => c.printing.scryfallId !== best.printing.scryfallId && c.printing.oracleId === best.printing.oracleId);
}

/** Mean brightness step between neighbouring pixels of the flattened card at a tenth of its size, away from its edges. */
export function detailOf(card: RGBAImage): number {
  const w = Math.round(CANON_WIDTH / 5);
  const h = Math.round(CANON_HEIGHT / 5);
  const g: GrayImage = card.width === w && card.height === h ? toGray(card) : resizeGray(toGray(card), w, h);
  const m = 6;
  let s = 0;
  let n = 0;
  for (let y = m; y < h - m; y++) {
    for (let x = m; x < w - m; x++) {
      const i = y * w + x;
      s += Math.abs(g.data[i] - g.data[i + 1]) + Math.abs(g.data[i] - g.data[i + w]);
      n++;
    }
  }
  return n ? s / n : 0;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
