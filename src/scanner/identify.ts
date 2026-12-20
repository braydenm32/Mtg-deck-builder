/**
 * The recogniser: photo in, ranked printings out.
 *
 *   1. Find the card in the frame and flatten it (geometry.ts).
 *   2. Picture first (artindex.ts): compare the artwork with every printing's.
 *      When one card clearly wins, that's the card, and only the collector
 *      line is read, to tell its reprints apart (the edition).
 *   3. Otherwise read it: OCR the title bar and fuzzy-match it against every
 *      card name, and OCR the collector line (set code, number, language).
 *   4. Fetch that name's printings and rank them by collector-line agreement
 *      plus how closely each one's picture matches the photo.
 *
 * If the name can't be read (e.g. a non-English card) but the collector
 * line can, the printing is looked up directly by set and number.
 */
import type { ArtMatch } from './artindex';
import { collectorScore, type CollectorInfo, type CopyrightInfo, editDistance, parseCollectorLine, parseCopyrightLine, setCodeVariants } from './collector';
import { CANON_HEIGHT, CANON_WIDTH, detectCard, guideRect, warpQuad, type CardDetection } from './geometry';
import { hammingHex, pHash } from './hash';
import {
  cropFraction,
  type GrayImage,
  maxChannel,
  minChannel,
  normalizePolarity,
  type Rect,
  clamp,
  resizeGray,
  rotate180,
  type RGBAImage,
  scaleGray,
  stretchContrast,
  toGray,
} from './image';
import { detectCardAnywhere } from './locate';
import { ART_REGION, COLLECTOR_REGION, COLLECTOR_RETRY_REGIONS, COPYRIGHT_REGION, NAME_BAND, NAME_REGION } from './layout';
import type { CardLookup, Printing } from './lookup';
import { type NameIndex, type NameMatch, normalizeName, similarity } from './names';
import type { OcrEngine } from './ocr';

export interface RecognizerDeps {
  ocr: OcrEngine;
  /** Every card name, or a loader for it (only needed when a card has to be read by its title). */
  names: NameIndex | (() => Promise<NameIndex>);
  lookup: CardLookup;
  /** Picture recognition: the printings whose artwork looks most like this upright card, best first. */
  art?: (card: RGBAImage) => ArtMatch[] | Promise<ArtMatch[]>;
  /** Loads a Scryfall image URL as RGBA (canvas in the browser, sharp in Node). */
  loadImage: (url: string) => Promise<RGBAImage>;
  /** Shared cache of image hashes by Scryfall id. */
  hashCache?: Map<string, Promise<ImageHashes | null>>;
}

export interface ImageHashes {
  card: string;
  art: string;
  /** Coarse colour layout of the art (4x4 cells, RGB relative to the art's average). */
  color?: number[];
  /** The same over the whole card: border and frame colours tell reprints of the same art apart. */
  cardColor?: number[];
}

export interface ReadResult {
  nameText: string;
  nameConfidence: number;
  collectorText: string;
  collector: CollectorInfo;
  /** The bottom copyright line, read when the collector line gave no set code. */
  copyrightText?: string;
  copyright?: CopyrightInfo;
  nameMatches: NameMatch[];
  /** The card was upside down in the photo (we rotated it). */
  upsideDown: boolean;
  /** The flattened, upright card image. */
  card: RGBAImage;
}

export interface CandidateScore {
  printing: Printing;
  /** Combined score, higher is better. */
  score: number;
  collectorScore: number;
  /** Hamming distance between the photo and Scryfall's image (0..64), if compared. */
  hashDistance?: number;
  /** How much this printing's artwork looks like the photo (cosine, see artindex.ts), if compared. */
  artSimilarity?: number;
}

export interface ScanResult {
  /**
   * matched: confident enough to add with one tap.
   * uncertain: we have a guess, ask the user to check name or printing.
   * not-found: nothing usable; let the user type the name.
   */
  status: 'matched' | 'uncertain' | 'not-found';
  best?: CandidateScore;
  candidates: CandidateScore[];
  name?: NameMatch;
  /**
   * The card's language (Scryfall code). Missing when the card was identified
   * but its language couldn't be told (e.g. an older Japanese card); ask.
   * The printing itself is usually the English one: the card database only
   * holds English printings, so a Japanese card is its English printing + lang.
   */
  lang?: string;
  read: Omit<ReadResult, 'card'>;
  detection?: CardDetection;
  /** What the picture said: the best match's similarity, and its lead over the best other card. */
  art?: { name: string; similarity: number; margin: number; sure: boolean };
  /**
   * Why a card the scanner knows still asks which printing it is: another printing looks the same
   * and nothing on this card told them apart (see `editionCheck`).
   *   list: its copy from The List (the original with a small mark bottom left);
   *   promo: a promo copy (the same card with a stamp on the art);
   *   edition: a reprint with the same art, and the set or year didn't read.
   */
  ask?: AskReason;
  timingsMs: Record<string, number>;
}

export type AskReason = 'list' | 'promo' | 'edition';

const NAME_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ',-.!?&:/àáâäéèêëíîïóôöúûüñçæÆ";
const COLLECTOR_WHITELIST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/•*.- ';
const COPYRIGHT_WHITELIST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/&.,- ';
const GOOD_NAME = 0.8;
const MAX_HASHED = 40;
/** A picture match this close names the card without reading its title... */
export const ART_SURE = 0.5;
/** ...when it also beats every other card by this much. */
export const ART_MARGIN = 0.1;
/**
 * Picture matches that are rarely wrong even on blurred, glared, colour-cast copies of all
 * 111k printings (1 in ~900). Below this, a card named by its picture is only added without
 * asking when the collector line or the title agrees.
 */
const ART_VERY_SURE = 0.65;
const ART_VERY_SURE_MARGIN = 0.15;
/** Printings compared by picture: enough to cover every reprint of a card with the same art. */
const ART_CANDIDATES = 100;
/**
 * Scryfall's scans of the same art differ a little (colour, crop): printings within ART_SAME of
 * the best count as the same art, and from there to ART_SAME + ART_SPREAD below it, less and less.
 */
const ART_SAME = 0.06;
const ART_SPREAD = 0.1;
/** Enough to confirm a card that the collector line named. */
const ART_LOOKS_LIKE = 0.5;
/** Below this, a title read is junk that happened to spell a real name. */
const ART_UNLIKE = 0.4;

/**
 * Flattens the card found in a camera frame.
 *
 * With a guide (the live camera), the card is expected near it; if its edges
 * aren't there, the whole frame is searched. Without one (an uploaded photo),
 * the whole frame is searched first. The guide box itself is the last resort.
 */
export function extractCard(frame: RGBAImage, guide?: Rect): { card: RGBAImage; detection: CardDetection } {
  let detection: CardDetection | null = null;
  if (guide) {
    detection = detectCard(frame, guide);
    if (detection.usedGuide) detection = detectCardAnywhere(frame) ?? detection;
  } else {
    detection = detectCardAnywhere(frame) ?? detectCard(frame, guideRect(frame.width, frame.height, 0.92));
  }
  return { card: warpQuad(frame, detection.quad, CANON_WIDTH, CANON_HEIGHT), detection };
}

type Channel = 'luma' | 'min' | 'max';

function prepText(img: RGBAImage, targetHeight: number, channel: Channel): GrayImage {
  const g = channel === 'min' ? minChannel(img) : channel === 'max' ? maxChannel(img) : toGray(img);
  const scaled = scaleGray(g, targetHeight / g.height);
  return normalizePolarity(stretchContrast(scaled));
}

interface NameRead {
  text: string;
  confidence: number;
  matches: NameMatch[];
}

/** Matches the whole OCR text and each line of it; the best-scoring line wins. */
function matchLines(text: string, names: NameIndex): NameMatch[] {
  const lines = [text, ...text.split('\n')].map((l) => l.trim()).filter((l) => l.length >= 2);
  let best: NameMatch[] = [];
  for (const l of [...new Set(lines)]) {
    const m = names.match(l, 5);
    if (m.length && (!best.length || m[0].score > best[0].score)) best = m;
  }
  return best;
}

const topScore = (r: NameRead) => r.matches[0]?.score ?? 0;

/**
 * Reads the name with a short cascade, stopping as soon as a read is good:
 *   1. the tall band as a block, min-channel (best single variant in tests)
 *   2. the tight title bar as one line, luma
 * The two fail on different cards, so together they cover most frames.
 */
async function namesOf(deps: RecognizerDeps): Promise<NameIndex> {
  if (typeof deps.names === 'function') deps.names = await deps.names();
  return deps.names;
}

async function readName(card: RGBAImage, deps: RecognizerDeps): Promise<NameRead> {
  const names = await namesOf(deps);
  const band = cropFraction(card, NAME_BAND);
  const r1 = await deps.ocr.recognize(prepText(band, 150, 'min'), { mode: 'block', whitelist: NAME_WHITELIST });
  let best: NameRead = { ...r1, matches: matchLines(r1.text, names) };
  if (topScore(best) >= 0.85) return best;
  const bar = cropFraction(card, NAME_REGION);
  const r2 = await deps.ocr.recognize(prepText(bar, 64, 'luma'), { mode: 'line', whitelist: NAME_WHITELIST });
  const second: NameRead = { ...r2, matches: matchLines(r2.text, names) };
  if (topScore(second) > topScore(best)) best = second;
  return best;
}

/** Stage 1: read the text on an already-flattened card. */
export async function readCard(cardImg: RGBAImage, deps: RecognizerDeps): Promise<ReadResult> {
  let card = cardImg;
  let upsideDown = false;
  let name = await readName(card, deps);
  if ((name.matches[0]?.score ?? 0) < GOOD_NAME) {
    const flipped = rotate180(card);
    const alt = await readName(flipped, deps);
    // Only turn it over for a convincing read: junk from a non-English title
    // can fuzzy-match some short name either way up.
    const altScore = alt.matches[0]?.score ?? 0;
    if (altScore >= GOOD_NAME && altScore > (name.matches[0]?.score ?? 0) + 0.1) {
      card = flipped;
      name = alt;
      upsideDown = true;
    }
  }
  // Only cards that print one (2015 frame on) have a collector line; a frame
  // with a readable name and nothing there is probably older, so don't retry.
  const lines = await readBottomLines(card, deps, (name.matches[0]?.score ?? 0) >= GOOD_NAME);
  return {
    nameText: name.text,
    nameConfidence: name.confidence,
    ...lines,
    nameMatches: name.matches,
    upsideDown,
    card,
  };
}

interface CollectorRead {
  text: string;
  info: CollectorInfo;
}

/** One read of the collector line at one crop. */
async function readCollectorLine(card: RGBAImage, deps: RecognizerDeps, region = COLLECTOR_REGION): Promise<CollectorRead> {
  const r = await deps.ocr.recognize(prepText(cropFraction(card, region), 150, 'max'), { mode: 'block', whitelist: COLLECTOR_WHITELIST });
  return { text: r.text, info: parseCollectorLine(r.text) };
}

/** The copyright line along the bottom of an older card ("© 1993-2003 Wizards of the Coast, Inc. 78/143"). */
async function readCopyrightLine(card: RGBAImage, deps: RecognizerDeps): Promise<{ text: string; info: CopyrightInfo }> {
  const r = await deps.ocr.recognize(prepText(cropFraction(card, COPYRIGHT_REGION), 120, 'luma'), { mode: 'block', whitelist: COPYRIGHT_WHITELIST });
  return { text: r.text, info: parseCopyrightLine(r.text) };
}

/**
 * The collector line (set code, number, language), retried at nearby crops
 * unless `noRetry`, plus the copyright line when no set code was read.
 * `enough`: what was read already settles it (no retries, no copyright line).
 */
async function readBottomLines(
  card: RGBAImage,
  deps: RecognizerDeps,
  noRetry: boolean,
  enough?: (info: CollectorInfo) => boolean,
  /** Leave the copyright line unread (the quick path only wants the collector line). */
  collectorOnly = false,
  /** How many of the nearby crops to try. */
  retries = COLLECTOR_RETRY_REGIONS.length,
  /** The first crop's read, already started (readCollectorLine). */
  first?: Promise<CollectorRead>,
): Promise<Pick<ReadResult, 'collectorText' | 'collector' | 'copyrightText' | 'copyright'>> {
  const readCollector = (region: typeof COLLECTOR_REGION) => readCollectorLine(card, deps, region);
  let col = await (first ?? readCollector(COLLECTOR_REGION));
  const nameIsGood = noRetry || !!enough?.(col.info);
  for (const region of COLLECTOR_RETRY_REGIONS.slice(0, retries)) {
    if ((col.info.setCode && col.info.collectorNumber) || nameIsGood) break;
    const alt = await readCollector(region);
    // Keep what each read got right: one may catch the number, another the set.
    const merged: CollectorInfo = alt.info.setCode ? { ...col.info, ...alt.info } : { ...alt.info, ...col.info };
    if (!alt.info.collectorNumber && col.info.collectorNumber) {
      merged.collectorNumber = col.info.collectorNumber;
      merged.setTotal = col.info.setTotal;
      merged.rarity = col.info.rarity;
    }
    if (alt.info.setCode || alt.info.collectorNumber) col = { text: `${col.text}\n${alt.text}`, info: merged };
  }
  const collector = col.info;
  let copyrightText: string | undefined;
  let copyright: CopyrightInfo | undefined;
  if (!collectorOnly && !collector.setCode && !enough?.(collector)) {
    // No set code: an older frame (number and year are in the copyright
    // line) or a misread one. Either way the copyright line helps.
    ({ text: copyrightText, info: copyright } = await readCopyrightLine(card, deps));
  }
  return { collectorText: col.text, collector, copyrightText, copyright };
}

export function imageHashes(img: RGBAImage): ImageHashes {
  // Compare at a common size so Scryfall's 488x680 and our 630x880 agree.
  const g = resizeGray(toGray(img), 244, 340);
  const art = cropFraction(g, ART_REGION);
  return { card: pHash(g), art: pHash(art), color: colorLayout(cropFraction(img, ART_REGION)), cardColor: colorLayout(img) };
}

/**
 * Mean colour of each cell of a 4x4 grid, each channel divided by its mean
 * over the whole art, so white balance and exposure mostly cancel out.
 * Separates unrelated arts that happen to share a similar brightness layout.
 */
export function colorLayout(art: RGBAImage, grid = 4): number[] {
  const cells: number[][] = [];
  const total = [0, 0, 0];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const sum = [0, 0, 0];
      let n = 0;
      const y1 = Math.floor(((gy + 1) * art.height) / grid);
      const x1 = Math.floor(((gx + 1) * art.width) / grid);
      for (let y = Math.floor((gy * art.height) / grid); y < y1; y += 2) {
        for (let x = Math.floor((gx * art.width) / grid); x < x1; x += 2) {
          const i = (y * art.width + x) * 4;
          sum[0] += art.data[i];
          sum[1] += art.data[i + 1];
          sum[2] += art.data[i + 2];
          n++;
        }
      }
      const mean = sum.map((v) => v / Math.max(1, n));
      cells.push(mean);
      for (let c = 0; c < 3; c++) total[c] += mean[c] / (grid * grid);
    }
  }
  return cells.flatMap((m) => m.map((v, c) => v / (total[c] + 1)));
}

/**
 * How different two card images look, weighting the art (the same in every
 * language and frame treatment) over the whole card. ~15-21 for the right
 * card in a real photo, 25+ for others.
 */
export function imageDistance(a: ImageHashes, b: ImageHashes): number {
  const hash = (hammingHex(a.card, b.card) + 2 * hammingHex(a.art, b.art)) / 3;
  return hash + 40 * colorDiff(a.color, b.color);
}

/** Mean absolute difference of two colour layouts (0 when either is missing). */
export function colorDiff(a?: number[], b?: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
  return diff / a.length;
}

function hashFor(p: Printing, deps: RecognizerDeps): Promise<ImageHashes | null> {
  const cache = deps.hashCache ?? (deps.hashCache = new Map());
  let h = cache.get(p.scryfallId);
  if (!h) {
    const url = p.imageNormal ?? p.imageSmall;
    h = url
      ? deps.loadImage(url).then(imageHashes, () => {
          cache.delete(p.scryfallId);
          return null;
        })
      : Promise.resolve(null);
    cache.set(p.scryfallId, h);
  }
  return h;
}

/** Stage 2: rank the printings of the read name. */
export async function rankPrintings(
  read: ReadResult,
  printings: Printing[],
  deps: RecognizerDeps,
  /** A printing the collector number already pinned down (counts as a full collector match). */
  pinned?: Printing,
  /** Picture matches: when given, they say which printings look like the photo (no downloads). */
  art?: ArtEvidence,
): Promise<CandidateScore[]> {
  const scored: CandidateScore[] = printings.map((printing) => ({
    printing,
    collectorScore: printing.scryfallId === pinned?.scryfallId ? 1 : collectorScore(read.collector, printing),
    score: 0,
    artSimilarity: art?.sims.get(printing.scryfallId),
  }));
  if (art) {
    // Printings that share an artwork look alike to the picture index whatever their edition: which of
    // them it put first is noise (each frame crops the art a little differently), so they share their best.
    const shared = new Map<string, number>();
    for (const c of scored) {
      const ill = c.printing.illustrationId;
      if (ill && c.artSimilarity !== undefined) shared.set(ill, Math.max(shared.get(ill) ?? -1, c.artSimilarity));
    }
    const sim = (c: CandidateScore) => (c.printing.illustrationId ? shared.get(c.printing.illustrationId) : undefined) ?? c.artSimilarity;
    const top = Math.max(0, ...scored.map((c) => sim(c) ?? 0));
    for (const c of scored) c.score = c.collectorScore + artFit(sim(c), top) + reprintPrior(c.printing);
    return scored.sort((a, b) => b.score - a.score);
  }
  const photo = imageHashes(read.card);
  // Hash the most promising ones: best collector agreement, then newest.
  const order = [...scored].sort((a, b) => b.collectorScore - a.collectorScore);
  const toHash = printings.length <= 1 ? [] : order.slice(0, MAX_HASHED);
  const colorOff = new Map<CandidateScore, number>();
  await Promise.all(
    toHash.map(async (c) => {
      const h = await hashFor(c.printing, deps);
      if (h) {
        c.hashDistance = (hammingHex(h.card, photo.card) + hammingHex(h.art, photo.art)) / 2;
        colorOff.set(c, colorDiff(h.cardColor, photo.cardColor));
      }
    }),
  );
  for (const c of scored) {
    // ~32 bits differ between unrelated images; identical art is usually < 10.
    const hashSim = c.hashDistance === undefined ? 0 : Math.max(0, 1 - c.hashDistance / 28);
    // Same art, different border or frame (Unlimited vs a modern reprint): colour tells them apart.
    const colorPenalty = 3 * (colorOff.get(c) ?? 0);
    c.score = c.collectorScore + hashSim - colorPenalty + reprintPrior(c.printing);
  }
  return scored.sort((a, b) => b.score - a.score);
}

/**
 * Looks up the printing named by the collector line, if it was read. Used to
 * confirm or overrule a shaky name read: "DOM 1" is Karn, Scion of Urza even
 * when the title bar came out as "Econ of Urza".
 */
async function collectorPrinting(read: ReadResult, deps: RecognizerDeps, expectFace?: string): Promise<Printing | null> {
  const { setCode, collectorNumber, lang } = read.collector;
  if (!setCode || !collectorNumber) return null;
  const find = (code: string) => deps.lookup.bySetAndNumber(code, collectorNumber, lang).catch(() => null);
  const exact = await find(setCode);
  if (exact) return exact;
  // A misread set code ("C91" for C21): accept a look-alike code only when the
  // card it names also fits the title or the printed rarity.
  const title = normalizeName(read.nameText);
  for (const code of setCodeVariants(setCode)) {
    const p = await find(code);
    if (!p) continue;
    const fit = similarity(normalizeName(p.name.split(' // ')[0]), title);
    if (fit >= 0.45 || rarityAgrees(read.collector, p) || frontFace(p.name) === expectFace) return p;
  }
  return null;
}

/**
 * Older cards print "74/175" and a year instead of a set code. Finds the sets
 * of that size with that card number, keeps those printed around that year,
 * then picks by the title (if readable) or by the picture (if not, e.g. a
 * Japanese card). `sure` means the pick is unambiguous.
 */
async function numberPrinting(read: ReadResult, deps: RecognizerDeps): Promise<{ printing: Printing; sure: boolean; distance?: number } | null> {
  if (!deps.lookup.byNumberAndTotal) return null;
  const number = read.collector.collectorNumber ?? read.copyright?.collectorNumber;
  const total = Number(read.collector.setTotal ?? read.copyright?.setTotal);
  if (!number || !total) return null;
  let cands = await deps.lookup.byNumberAndTotal(number, total).catch(() => [] as Printing[]);
  const year = read.copyright?.year;
  if (year) {
    const near = cands.filter((p) => {
      const y = Number(p.releasedAt?.slice(0, 4));
      return !y || (y >= year - 1 && y <= year + 1);
    });
    if (near.length) cands = near;
  }
  if (!cands.length) return null;

  // A readable title settles it.
  const title = normalizeName(read.nameText);
  const fits = cands
    .map((p) => ({ p, fit: similarity(normalizeName(p.name.split(' // ')[0]), title) }))
    .sort((a, b) => b.fit - a.fit);
  if (fits[0].fit >= 0.6 && (fits.length === 1 || fits[0].fit - fits[1].fit >= 0.2)) return { printing: fits[0].p, sure: true };
  if (fits.length > 20) return null;

  // Otherwise compare the pictures (the art is the same in every language).
  const photo = imageHashes(read.card);
  const scored = (
    await Promise.all(
      cands.map(async (p) => {
        const h = await hashFor(p, deps);
        return h ? { p, d: imageDistance(h, photo) } : null;
      }),
    )
  )
    .filter((x): x is { p: Printing; d: number } => !!x)
    .sort((a, b) => a.d - b.d);
  // Real photos: foreign text and lighting keep even the right card well above zero.
  if (!scored.length || scored[0].d > 28) return null;
  const margin = scored.length > 1 ? scored[1].d - scored[0].d : 32;
  if (margin < 4) return null;
  const titleAgrees = fits[0].p.scryfallId === scored[0].p.scryfallId && fits[0].fit >= 0.4;
  return { printing: scored[0].p, sure: margin >= 6 && (scored[0].d <= 24 || titleAgrees), distance: scored[0].d };
}

/**
 * Whether the photo looks like Scryfall's image of this printing: confirms a
 * set + number read when the title can't (a Japanese card, say).
 */
async function looksLike(read: ReadResult, p: Printing, deps: RecognizerDeps, art?: ArtEvidence): Promise<boolean> {
  const sim = art?.sims.get(p.scryfallId);
  if (sim !== undefined) return sim >= ART_LOOKS_LIKE;
  const h = await hashFor(p, deps);
  if (!h) return false;
  const d = imageDistance(h, imageHashes(read.card));
  return d <= 24;
}

function rarityAgrees(info: CollectorInfo, p: Printing): boolean {
  return !!info.rarity && !!p.rarity && p.rarity[0].toUpperCase() === info.rarity;
}

/**
 * A small nudge towards the ordinary printing when two look the same: The
 * List reprints ("plst", numbers like "AFR-6") and promos copy the original's
 * art and frame exactly.
 */
function reprintPrior(p: Printing): number {
  if (p.variantRank !== undefined) return -0.006 * Math.min(p.variantRank, 10);
  let prior = 0;
  if (/^[A-Z0-9]{3,5}-\d/i.test(p.collectorNumber)) prior -= 0.03;
  if (p.promo) prior -= 0.02;
  return prior;
}

/** What the picture said about a card. */
export interface ArtEvidence {
  /** Similarity by printing id (the closest ART_CANDIDATES printings). */
  sims: Map<string, number>;
  /** Cards (by front face), best first, with their best printing's similarity. */
  names: { name: string; face: string; similarity: number }[];
  /** The top card is clearly the one in the photo. */
  sure: boolean;
  /** The card was matched turned around (it was upside down in the photo). */
  upsideDown: boolean;
}

const frontFace = (name: string) => name.split(' // ')[0];

/** 1 for the printing that looks most like the photo (and its same-art reprints), 0 for different art. */
function artFit(sim: number | undefined, top: number): number {
  return sim === undefined ? 0 : clamp(1 - (top - sim - ART_SAME) / ART_SPREAD, 0, 1);
}

async function artLook(card: RGBAImage, deps: RecognizerDeps, upsideDown: boolean): Promise<ArtEvidence | null> {
  const matches = (await deps.art!(card)).slice(0, ART_CANDIDATES);
  if (!matches.length) return null;
  const printings = await deps.lookup.byIds!(matches.map((m) => m.id));
  const sims = new Map(matches.map((m) => [m.id, m.similarity]));
  // Group by front face: an art-series card "X // X" and a token named like a card aren't rivals.
  const byFace = new Map<string, { name: string; face: string; similarity: number }>();
  for (const p of printings) {
    const sim = sims.get(p.scryfallId) ?? 0;
    const face = frontFace(p.name);
    const had = byFace.get(face);
    if (!had) byFace.set(face, { name: p.name, face, similarity: sim });
    else {
      had.similarity = Math.max(had.similarity, sim);
      // The card's own name rather than an art-series card's "X // X".
      if (p.name.length < had.name.length) had.name = p.name;
    }
  }
  const names = [...byFace.values()].sort((a, b) => b.similarity - a.similarity);
  const top = names[0];
  const sure = !!top && top.similarity >= ART_SURE && top.similarity - (names[1]?.similarity ?? 0) >= ART_MARGIN;
  return { sims, names, sure, upsideDown };
}

/** Picture recognition, upright first, then turned around. Null without an index or card data. */
export async function artEvidence(card: RGBAImage, deps: RecognizerDeps): Promise<{ evidence: ArtEvidence; card: RGBAImage } | null> {
  if (!deps.art || !deps.lookup.byIds) return null;
  const up = await artLook(card, deps, false);
  if (up?.sure) return { evidence: up, card };
  const flipped = rotate180(card);
  const down = await artLook(flipped, deps, true);
  // Only a clear match counts the other way up (art upside down can look a little like anything).
  if (down?.sure) return { evidence: down, card: flipped };
  return up ? { evidence: up, card } : null;
}

function artSummary(ev: ArtEvidence | undefined): ScanResult['art'] {
  if (!ev?.names.length) return undefined;
  const [top, next] = ev.names;
  return { name: top.name, similarity: round3(top.similarity), margin: round3(top.similarity - (next?.similarity ?? 0)), sure: ev.sure };
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Full pipeline on an already-flattened, upright-or-upside-down card image. */
export async function identifyCard(cardImg: RGBAImage, deps: RecognizerDeps): Promise<ScanResult> {
  const t0 = now();
  const art = await artEvidence(cardImg, deps).catch((e) => {
    // A broken index must not stop scanning: read the card instead.
    console.warn('art recognition failed', e);
    return null;
  });
  const artMs = now() - t0;
  if (art?.evidence.sure) {
    const res = await identifyByArt(art.card, art.evidence, deps);
    if (res && (res.name?.score ?? 0) >= 1) return { ...res, timingsMs: { art: artMs, ...res.timingsMs } };
    if (res) {
      // Only the picture vouches for it (no collector line or title agrees): read the card, and
      // keep the picture's guess unless the title clearly reads as another card.
      const read = await identifyByReading(cardImg, deps, art.evidence);
      const other = read.name && read.name.score >= GOOD_NAME && frontFace(read.name.name) !== frontFace(res.name!.name);
      const pick = other ? { ...read, art: res.art } : res;
      return { ...pick, timingsMs: { art: artMs, ...res.timingsMs, reread: read.timingsMs.read } };
    }
  }
  const res = await identifyByReading(cardImg, deps, art?.evidence);
  return { ...res, art: artSummary(art?.evidence), timingsMs: { ...(art ? { art: artMs } : {}), ...res.timingsMs } };
}

/**
 * The picture named the card: read only the bottom lines for the edition (and
 * the title only when the language isn't printed). Null when the collector
 * line names a different card: then it's read in full.
 */
async function identifyByArt(card: RGBAImage, art: ArtEvidence, deps: RecognizerDeps): Promise<ScanResult | null> {
  const t0 = now();
  const top = art.names[0];
  // The name's printings first, so reading can stop as soon as the collector line matches one.
  const english = await deps.lookup.printingsByName(top.name);
  // Printings from before the 2015 frame have no collector line: when every printing that looks
  // like the photo is one of those, looking for the line in other places is wasted reading.
  const oldFrame = !lookAlikes(english, art).some(hasCollectorLine);
  const lines = await readBottomLines(card, deps, oldFrame, (info) => {
    // The language, and set and number or a number only one printing has (not also a The List copy).
    const hits = english.filter((p) => collectorScore(info, p) >= 0.45);
    return !!info.lang && (hits.some((p) => collectorScore(info, p) >= 1) || hits.length === 1);
  });
  const read: ReadResult = { nameText: '', nameConfidence: 0, ...lines, nameMatches: [], upsideDown: art.upsideDown, card };
  // Older cards print their number in the copyright line ("57/350"): it tells same-art reprints apart too.
  const { collector, copyright } = lines;
  if (!collector.collectorNumber && copyright?.collectorNumber) {
    read.collector = { ...collector, collectorNumber: copyright.collectorNumber, setTotal: collector.setTotal ?? copyright.setTotal };
  }
  const t1 = now();
  const timingsMs: Record<string, number> = { read: t1 - t0 };

  const byCollector = await collectorPrinting(read, deps, top.face);
  if (byCollector && frontFace(byCollector.name) !== top.face) return null;
  let printings = read.collector.lang && read.collector.lang !== 'en' ? await deps.lookup.printingsByName(top.name, { lang: read.collector.lang }) : english;
  if (!printings.length) return null;
  if (byCollector && !printings.some((p) => p.scryfallId === byCollector.scryfallId)) printings = [byCollector, ...printings];
  // ...and its year: "1993-1998" isn't Eighth Edition's 57/350.
  const year = byCollector ? undefined : copyright?.year;
  const byYear = (list: CandidateScore[]) => {
    if (!year) return list;
    for (const c of list) {
      const y = Number(c.printing.releasedAt?.slice(0, 4));
      if (y && (y < year - 1 || y > year + 1)) c.score -= 0.5;
    }
    return list.sort((a, b) => b.score - a.score);
  };
  let candidates = byYear(await rankPrintings(read, printings, deps, byCollector ?? undefined, art));
  // Same art and nothing on the collector line to tell them apart (older cards): compare the
  // whole card, borders and all, with Scryfall's pictures of the few that tie.
  const tied = candidates.filter((c) => candidates[0].score - c.score < 0.2);
  if (tied.length > 1 && !byCollector) {
    const reranked = byYear(await rankPrintings(read, tied.slice(0, 12).map((c) => c.printing), deps));
    const order = new Map(reranked.map((c, i) => [c.printing.scryfallId, { i, c }]));
    candidates = [
      ...reranked.map((c) => ({ ...c, artSimilarity: art.sims.get(c.printing.scryfallId) })),
      ...candidates.filter((c) => !order.has(c.printing.scryfallId)),
    ];
  }
  timingsMs.rank = now() - t1;
  const best = candidates[0];
  const second = candidates[1];
  const clearPrinting = !second || best.score - second.score >= 0.2 || best.collectorScore >= 1;

  // A second opinion before adding without asking: the collector line agrees (set or number),
  // or the picture is very clear, or the title reads as this card.
  const margin = top.similarity - (art.names[1]?.similarity ?? 0);
  const collectorAgrees = best.collectorScore >= 0.5;
  const verySure = top.similarity >= ART_VERY_SURE && margin >= ART_VERY_SURE_MARGIN;
  // The title is also how an unmarked card's language is told (English if it reads as the name).
  // ...and how a misread language code is caught (see cardLanguage).
  const needTitle = (!read.collector.lang && (best.printing.lang ?? 'en') === 'en') || (!collectorAgrees && !verySure) || foreign(read.collector.lang);
  let titleAgrees = false;
  if (needTitle) {
    const t2 = now();
    const title = await readTitleText(card, deps, best.printing.name);
    read.nameText = title.text;
    read.nameConfidence = title.confidence;
    titleAgrees = titleFit(read.nameText, best.printing.name) >= 0.4;
    timingsMs.title = now() - t2;
  }
  const lang = cardLanguage(read, best.printing);
  const confirmed = collectorAgrees || verySure || titleAgrees;
  const name: NameMatch = { name: best.printing.name, matchedFace: frontFace(best.printing.name), score: confirmed ? 1 : 0.7 };
  // Last: is the edition told apart from the card's other printings with this art?
  const edition = lang && confirmed ? await editionCheck(best, candidates, read, deps, art, true) : { settled: true };
  return {
    status: clearPrinting && lang && confirmed && edition.settled ? 'matched' : 'uncertain',
    best,
    candidates,
    name,
    lang,
    read: withoutCard(read),
    art: artSummary(art),
    ...(edition.ask ? { ask: edition.ask } : {}),
    timingsMs,
  };
}

/**
 * The title's text, checked against the name the picture gave (no list of every name needed):
 * enough to tell an English card from another language. The same two reads as readName.
 */
async function readTitleText(card: RGBAImage, deps: RecognizerDeps, expect: string): Promise<{ text: string; confidence: number }> {
  const r1 = await deps.ocr.recognize(prepText(cropFraction(card, NAME_BAND), 150, 'min'), { mode: 'block', whitelist: NAME_WHITELIST });
  if (titleFit(r1.text, expect) >= 0.85) return r1;
  const r2 = await deps.ocr.recognize(prepText(cropFraction(card, NAME_REGION), 64, 'luma'), { mode: 'line', whitelist: NAME_WHITELIST });
  return titleFit(r2.text, expect) > titleFit(r1.text, expect) ? r2 : r1;
}

/**
 * A language code other than English. The code is two tiny letters, and a misread one ("EN" as
 * "CS", a set code "SLP" as "SP") would save an English card as Chinese or Spanish, so the title
 * is read as well: a foreign card's title doesn't spell the English name.
 */
const foreign = (lang: string | undefined) => !!lang && lang !== 'en';
/** A title read this close to the card's English name is the English name. */
const TITLE_IS_ENGLISH = 0.7;

/** Magic 2015: the first set with the collector line this scanner reads (set code, number, language). */
const COLLECTOR_LINE_SINCE = '2014-07-18';
/** Whether a printing has that line (unknown dates count: reading will tell). */
const hasCollectorLine = (p: Printing) => !p.releasedAt || p.releasedAt >= COLLECTOR_LINE_SINCE;

/** The printings whose artwork looks like the photo as much as the best one does (its same-art reprints). */
function lookAlikes(printings: Printing[], art: ArtEvidence): Printing[] {
  const top = art.names[0]?.similarity ?? 0;
  return printings.filter((p) => artFit(art.sims.get(p.scryfallId), top) > 0);
}

/**
 * What a printing's collector line shows, as "SET NUMBER". The List's copies ("ori-60") and the promo
 * copies of a set ("pori" 60s, 60p: prerelease and promo pack) print the original's set code and number:
 * only a small mark (bottom left) or a stamp on the art tells them from it.
 */
export function printedLine(p: Printing, family: readonly Printing[]): string {
  const list = /^([a-z0-9]{3,5})-(\d+[a-z]?)$/i.exec(p.collectorNumber);
  const n = plainNumber(p.collectorNumber);
  if (list) return `${list[1]} ${n}`.toUpperCase();
  const base = /^p([a-z0-9]{3,4})$/i.exec(p.set)?.[1]?.toLowerCase();
  if (base && family.some((q) => q.set.toLowerCase() === base && plainNumber(q.collectorNumber) === n)) return `${base} ${n}`.toUpperCase();
  return `${p.set} ${n}`.toUpperCase();
}

/**
 * Whether two printings have different artwork. By Scryfall's artwork id when both have one (the card
 * database), else by the picture: one of them unlike the photo. Else `unknown`.
 */
function differentArt(a: Printing, b: Printing, art: ArtEvidence | undefined, unknown = true): boolean {
  if (a.illustrationId && b.illustrationId) return a.illustrationId !== b.illustrationId;
  if (a.uniqueArt || b.uniqueArt) return true;
  // (A printing outside the closest pictures, of a card with very many, is unknown too.)
  const [sa, sb] = [art?.sims.get(a.scryfallId), art?.sims.get(b.scryfallId)];
  if (!art || sa === undefined || sb === undefined) return unknown;
  const top = art.names[0]?.similarity ?? 0;
  return !(artFit(sa, top) > 0 && artFit(sb, top) > 0);
}

/** The printings of the same card (in the same language) that print the same collector line as `best` and share its art. */
function lineTwins(best: Printing, printings: readonly Printing[], art?: ArtEvidence): Printing[] {
  const line = printedLine(best, printings);
  const face = frontFace(best.name);
  return printings.filter(
    (t) => t.scryfallId !== best.scryfallId && t.lang === best.lang && frontFace(t.name) === face && printedLine(t, printings) === line && !differentArt(best, t, art, false),
  );
}

const twinReason = (best: Printing, twin: Printing): AskReason => (best.set === 'plst' || twin.set === 'plst' ? 'list' : 'promo');

/**
 * Whether a card with a List or promo copy that prints the same line asks which one it is. The owner's
 * bar is no wrong printing added without asking, so both ask (about 1 card in 12 has a List copy, and
 * most rares since 2015 have prerelease and promo pack copies). Turning one off adds the regular
 * printing by rule instead, and a List or promo copy scanned is then saved as the regular printing.
 */
const ASK_ABOUT_TWINS: Record<'list' | 'promo', boolean> = { list: true, promo: true };

/**
 * How unlike two card images are, for telling same-art printings apart by their frame and border:
 * the whole card's and the art box's hashes, and the whole card's colour layout (white or black border).
 */
export function lookDistance(a: ImageHashes, b: ImageHashes): number {
  return (hammingHex(a.card, b.card) + hammingHex(a.art, b.art)) / 2 + LOOK_COLOR * colorDiff(a.cardColor, b.cardColor);
}
/** The colour layout's weight in lookDistance (as in rankPrintings: 3 points of score against 28 bits). */
const LOOK_COLOR = 84;
/**
 * Two printings whose pictures on Scryfall are closer than this look the same in a photo (scans of the
 * same frame and border differ this much): the photo can't choose between them.
 */
export const LOOK_APART = 12;
/** ...and when they do look different, the photo must be this much nearer one of them. */
export const LOOK_LEAD = 6;
/** More same-art printings than this to tell apart by looks alone: ask. */
const LOOK_MAX_TWINS = 12;

/** The edition is told from every printing that shares the card's art, or the scan asks (`ask`). */
interface EditionCheck {
  settled: boolean;
  ask?: AskReason;
}

/**
 * Whether anything on the card tells `best` from each other printing of the card with the same art
 * (the picture can't: it matches them all). For each one, any of:
 *   - the collector line (or an older card's number) reads as `best`'s and not as the other's;
 *   - a modern collector line with `best`'s set code is there, and the other is older than such lines;
 *   - on a card from before collector lines, the copyright line's year fits `best`'s release and not the other's;
 *   - on the server, the two look different (frame, border colour) on Scryfall's pictures, and the
 *     photo is clearly nearer `best` (`looks`).
 * The List's copies and promo copies print the same line: nothing read can tell them apart, so they
 * always ask, with the original first.
 */
async function editionCheck(
  best: CandidateScore,
  candidates: readonly CandidateScore[],
  read: ReadResult,
  deps: RecognizerDeps,
  art: ArtEvidence | undefined,
  looks: boolean,
): Promise<EditionCheck> {
  const family = candidates.map((c) => c.printing);
  const b = best.printing;
  // The List was printed in English only: a card that reads as another language isn't its List copy.
  const ruledOut = (t: Printing) => foreign(read.collector.lang) && (t.set === 'plst') !== (b.set === 'plst');
  const sameLine = lineTwins(b, family, art);
  const twins = sameLine.filter((t) => !ruledOut(t) && ASK_ABOUT_TWINS[twinReason(b, t) as 'list' | 'promo']);
  if (twins.length) return { settled: false, ask: twinReason(b, twins[0]) };
  const face = frontFace(b.name);
  const { collector, copyright } = read;
  const year = copyright?.year;
  // A modern line was read, with (nearly) this printing's set code: so not a printing from before such lines.
  const bSet = printedLine(b, family).split(' ')[0];
  const modernLine = !!collector.setCode && !!collector.lang && editDistance(collector.setCode, bSet) <= 1 && hasCollectorLine(b);
  const open: CandidateScore[] = [];
  for (const t of candidates) {
    // (The same printing in another language is the same edition.)
    if (t === best || t.printing.lang !== b.lang || frontFace(t.printing.name) !== face || ruledOut(t.printing) || sameLine.includes(t.printing)) continue;
    if (differentArt(b, t.printing, art)) continue;
    if (best.collectorScore - t.collectorScore >= 0.45) continue;
    if (modernLine && !hasCollectorLine(t.printing)) continue;
    // (Older cards only: some later reprints keep the first printing's year, Mystery Booster playtest cards for one.
    // One misread digit names another year, so not when the picture clearly matched the other printing better.)
    if (year && !hasCollectorLine(b) && nearYear(b, year) && !nearYear(t.printing, year) && !pictureLeans(t.printing, b, art)) continue;
    open.push(t);
  }
  if (!open.length) return { settled: true };
  if (!looks || open.length > LOOK_MAX_TWINS) return { settled: false, ask: 'edition' };
  const [mine, ...theirs] = await Promise.all([b, ...open.map((t) => t.printing)].map((x) => hashFor(x, deps)));
  if (!mine) return { settled: false, ask: 'edition' };
  const photo = imageHashes(read.card);
  const mineToPhoto = lookDistance(mine, photo);
  const apart = theirs.every((h) => !!h && lookDistance(mine, h) >= LOOK_APART && lookDistance(h, photo) - mineToPhoto >= LOOK_LEAD);
  return apart ? { settled: true } : { settled: false, ask: 'edition' };
}

/** The picture matched `a`'s artwork clearly better than `b`'s (Legends' black border against Anthologies' white, say). */
const pictureLeans = (a: Printing, b: Printing, art: ArtEvidence | undefined) => {
  const sa = art?.sims.get(a.scryfallId);
  const sb = art?.sims.get(b.scryfallId);
  return sa !== undefined && sb !== undefined && sa - sb >= ART_MARGIN;
};

export interface QuickOutcome {
  /** Settled: the picture named the card and its collector line named one of that card's printings. */
  result?: ScanResult;
  /**
   * Why it wasn't settled here:
   *   picture: the picture didn't clearly name one card (another frame may, or the card must be read);
   *   old-frame: the card has no collector line to settle the edition with (it must be read in full);
   *   unread: the collector line didn't read as one of the card's printings (another frame may);
   *   disagrees: the picture and the text say different things (read it in full);
   *   stopped: the caller didn't want it read (see `stop`).
   */
  why?: 'picture' | 'old-frame' | 'unread' | 'disagrees' | 'stopped';
  /** With `unread`: nothing like a collector line was there at all (an older card, most likely), not even a number. */
  blank?: boolean;
  /** What the picture said, either way. */
  art?: ScanResult['art'];
  timingsMs: Record<string, number>;
}

export interface QuickOptions {
  /** Asked once the picture has been looked at, before anything is read: true leaves it there. */
  stop?: (art: ArtEvidence | undefined) => boolean;
  /**
   * Read the collector line while the picture is being looked at (they run in different workers on
   * the phone). Worth it for the first look at a card; a look that `stop` may end wastes the read.
   */
  early?: boolean;
  /**
   * When the picture isn't sure, read the title against every card name (`deps.names`) and settle
   * the card if the collector line names a printing of that same card. Costs two or three reads.
   */
  readTitle?: boolean;
}

/**
 * The quick path, for the phone: the answer only when the picture and the text settle it between
 * them, with nothing downloaded. Stricter than the full pipeline: the picture must clearly name one
 * card and the collector line must read as the set and number of one of that card's printings that
 * looks like the photo, with the language printed. Older cards (no collector line) settle when their
 * artwork was printed only once, or when the copyright line's number and year name one printing, and
 * the title reads as the English name. With `readTitle`, a card whose picture isn't sure settles when
 * the title and the collector line name the same card. Anything else is left for another frame or
 * for the full read (identifyCard).
 */
export async function identifyQuick(
  cardImg: RGBAImage,
  deps: RecognizerDeps,
  options?: QuickOptions | QuickOptions['stop'],
): Promise<QuickOutcome> {
  const opts: QuickOptions = typeof options === 'function' ? { stop: options } : (options ?? {});
  const t0 = now();
  // The first read of the collector line can start now: it doesn't depend on what the picture says.
  const early = opts.early ? readCollectorLine(cardImg, deps) : undefined;
  // (Left unawaited when nothing reads it, so a failure there mustn't surface on its own.)
  early?.catch(() => {});
  const found = await artEvidence(cardImg, deps);
  const timingsMs: Record<string, number> = { art: now() - t0 };
  const art = artSummary(found?.evidence);
  if (opts.stop?.(found?.evidence)) return { why: 'stopped', art, timingsMs };
  if (!found?.evidence.sure) {
    return opts.readTitle ? quickByTitle(cardImg, deps, found?.evidence, early, art, timingsMs) : { why: 'picture', art, timingsMs };
  }
  const { evidence, card } = found;
  // Turned around: the early read was of the wrong edge.
  const first = card === cardImg ? early : undefined;
  const top = evidence.names[0];
  const english = await deps.lookup.printingsByName(top.name);
  const alike = lookAlikes(english, evidence);
  if (!alike.some(hasCollectorLine)) return quickOldFrame(card, deps, evidence, english, first, art, timingsMs);

  const t1 = now();
  const settles = (info: CollectorInfo) => !!info.lang && english.some((p) => collectorScore(info, p) >= 1);
  // One second go at most: on the phone the next frame is another chance, and a card that stays
  // unread is better handed to the server soon than read over and over here.
  const lines = await readBottomLines(card, deps, false, settles, true, 1, first);
  const read: ReadResult = { nameText: '', nameConfidence: 0, ...lines, nameMatches: [], upsideDown: evidence.upsideDown, card };
  timingsMs.read = now() - t1;
  const byCollector = await collectorPrinting(read, deps, top.face);
  const lang = read.collector.lang;
  if (!byCollector || !lang) {
    const { collectorNumber, setCode } = read.collector;
    // Nothing like a modern line, and some of the look-alikes are older printings: try those.
    if (!setCode && !lang && alike.some((p) => !hasCollectorLine(p))) {
      const old = await quickOldFrame(card, deps, evidence, english, Promise.resolve({ text: lines.collectorText, info: lines.collector }), art, timingsMs);
      if (old.result) return old;
    }
    return { why: 'unread', blank: !collectorNumber && !setCode && !lang, art, timingsMs };
  }
  if (frontFace(byCollector.name) !== top.face) return { why: 'disagrees', art, timingsMs };
  // One misread digit can name another printing of the same card (its showcase or extended-art
  // version in the same set): the printing must also be one that looks like the photo.
  if (artFit(evidence.sims.get(byCollector.scryfallId), top.similarity) < 0.5) return { why: 'disagrees', art, timingsMs };
  if (foreign(lang)) {
    const t2 = now();
    const title = await readTitleText(card, deps, byCollector.name);
    read.nameText = title.text;
    read.nameConfidence = title.confidence;
    timingsMs.title = now() - t2;
    if (titleFit(title.text, byCollector.name) >= TITLE_IS_ENGLISH) return { why: 'disagrees', art, timingsMs };
  }
  let printings = lang !== 'en' ? await deps.lookup.printingsByName(top.name, { lang }) : english;
  if (!printings.some((p) => p.scryfallId === byCollector.scryfallId)) printings = [byCollector, ...printings];
  const candidates = await rankPrintings(read, printings, deps, byCollector, evidence);
  const best = candidates[0];
  if (best.printing.scryfallId !== byCollector.scryfallId) return { why: 'disagrees', art, timingsMs };
  const name: NameMatch = { name: best.printing.name, matchedFace: frontFace(best.printing.name), score: 1 };
  return { result: await settledOrAsk({ status: 'matched', best, candidates, name, lang, read: withoutCard(read), art, timingsMs }, read, deps, evidence), art, timingsMs };
}

/**
 * The phone's answer: added without asking when the edition is told from every same-art printing,
 * else asked here and now (the server could tell no more: a List or promo copy prints the same line).
 */
async function settledOrAsk(result: ScanResult, read: ReadResult, deps: RecognizerDeps, evidence: ArtEvidence): Promise<ScanResult> {
  const edition = await editionCheck(result.best!, result.candidates, read, deps, evidence, false);
  return edition.settled ? result : { ...result, status: 'uncertain', ask: edition.ask };
}

/** A unique artwork's printing must beat every other printing of the card by this much in the picture. */
const UNIQUE_ART_LEAD = 0.1;
/** Exodus: the first set whose cards print their number ("78/143") in the copyright line. */
const NUMBERED_SINCE = '1998-06-15';

/** The collector number without The List's set prefix, a star or letters, and leading zeros ("SCG-078★" → "78"). */
const plainNumber = (cn: string) => cn.replace(/^[A-Za-z0-9]{3,5}-/, '').replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '');

/** Printed within a year of the copyright line's year (sets come out around the turn of a year). */
const nearYear = (p: Printing, year: number) => {
  const y = Number(p.releasedAt?.slice(0, 4));
  return !!y && y >= year - 1 && y <= year + 1;
};

/**
 * An older card (no modern collector line) on the phone. The edition is settled when
 *   - the printing the picture matches has artwork no other printing has (`uniqueArt`) and beats the
 *     card's other printings clearly, or
 *   - the copyright line's number and year ("© 1993-2003 … 78/143") fit exactly one of the card's
 *     printings, and that printing is one the photo looks like;
 * and the language when the title reads as the English name (else the full read asks). A modern line
 * where none was expected (a reprint newer than the card list) leaves it to the full read too.
 */
async function quickOldFrame(
  card: RGBAImage,
  deps: RecognizerDeps,
  evidence: ArtEvidence,
  english: Printing[],
  first: Promise<CollectorRead> | undefined,
  art: ScanResult['art'],
  timingsMs: Record<string, number>,
): Promise<QuickOutcome> {
  const leave: QuickOutcome = { why: 'old-frame', art, timingsMs };
  const t0 = now();
  const sims = evidence.sims;
  // The printing the picture matches best, and how far ahead of the card's other printings it is.
  // Printings outside the closest matches are no closer than the last of those.
  const floor = Math.min(...sims.values());
  const ranked = english.map((p) => ({ p, sim: sims.get(p.scryfallId) ?? floor })).sort((a, b) => b.sim - a.sim);
  const best = ranked[0];
  if (!best) return leave;
  const lead = best.sim - (ranked[1]?.sim ?? floor);
  const olds = lookAlikes(english, evidence).filter((p) => !hasCollectorLine(p));
  const unique = !!best.p.uniqueArt && !hasCollectorLine(best.p) && lead >= UNIQUE_ART_LEAD;
  // Cards printed before collector numbers (Exodus) can only be settled by unique art: don't read for nothing.
  if (!unique && !olds.some((p) => (p.releasedAt ?? '') >= NUMBERED_SINCE)) return leave;

  const col = await (first ?? readCollectorLine(card, deps));
  if (col.info.setCode || col.info.lang) {
    timingsMs.read = now() - t0;
    return { why: 'unread', blank: false, art, timingsMs };
  }
  // The bottom-left crop often catches the copyright line's end; else read the line itself.
  let copyrightText = col.text;
  let copy = parseCopyrightLine(col.text);
  if (!unique && !(copy.collectorNumber && copy.year)) {
    const line = await readCopyrightLine(card, deps);
    copyrightText = line.text;
    copy = { year: copy.year ?? line.info.year, ...(copy.collectorNumber ? copy : line.info) };
    if (!copy.year && line.info.year) copy.year = line.info.year;
  }
  timingsMs.read = now() - t0;

  let printing: Printing | undefined;
  if (unique) {
    // What the copyright line says, if it was read, must not contradict it.
    const n = copy.collectorNumber;
    if ((!n || plainNumber(best.p.collectorNumber) === n) && (!copy.year || nearYear(best.p, copy.year))) printing = best.p;
  } else if (copy.collectorNumber && copy.year) {
    // Same number on a List copy or a ★ foil printing counts too: then it isn't settled.
    const fits = english.filter((p) => plainNumber(p.collectorNumber) === copy.collectorNumber);
    if (fits.length === 1 && olds.includes(fits[0]) && nearYear(fits[0], copy.year!)) printing = fits[0];
  }
  if (!printing) return leave;

  const t1 = now();
  const title = await readTitleText(card, deps, printing.name);
  timingsMs.title = now() - t1;
  if (titleFit(title.text, printing.name) < TITLE_IS_ENGLISH) return leave;

  const read: ReadResult = {
    nameText: title.text,
    nameConfidence: title.confidence,
    collectorText: col.text,
    collector: { ...col.info, collectorNumber: copy.collectorNumber, setTotal: copy.setTotal },
    copyrightText,
    copyright: copy,
    nameMatches: [],
    upsideDown: evidence.upsideDown,
    card,
  };
  const candidates = await rankPrintings(read, english, deps, printing, evidence);
  if (candidates[0]?.printing.scryfallId !== printing.scryfallId) return leave;
  const name: NameMatch = { name: printing.name, matchedFace: frontFace(printing.name), score: 1 };
  // Nothing settled after all (a twin nothing read tells apart): the server reads it in full.
  if (!(await editionCheck(candidates[0], candidates, read, deps, evidence, false)).settled) return leave;
  return { result: { status: 'matched', best: candidates[0], candidates, name, lang: 'en', read: withoutCard(read), art, timingsMs }, art, timingsMs };
}

/** A title read this well names the card without the picture's help (with the collector line agreeing). */
const TITLE_ALONE = 0.9;

/**
 * Without the picture, nothing but the collector line picks the printing: it must not be one misread
 * digit from another printing of the card in the same set ("0316" for "0318"), and the rarity letter,
 * when read, must agree.
 */
function clearOfSiblings(p: Printing, printings: Printing[], info: CollectorInfo): boolean {
  if (info.rarity && !rarityAgrees(info, p)) return false;
  const number = plainNumber(p.collectorNumber);
  return !printings.some((o) => o.scryfallId !== p.scryfallId && o.set === p.set && editDistance(plainNumber(o.collectorNumber), number) <= 1);
}

/**
 * A card whose picture isn't sure (glare on a foil, say): the title is read against every card name,
 * and it's settled only when the collector line names a printing of that same card, in English, that
 * looks like the photo at least a little.
 */
async function quickByTitle(
  card: RGBAImage,
  deps: RecognizerDeps,
  evidence: ArtEvidence | undefined,
  early: Promise<CollectorRead> | undefined,
  art: ScanResult['art'],
  timingsMs: Record<string, number>,
): Promise<QuickOutcome> {
  const leave: QuickOutcome = { why: 'picture', art, timingsMs };
  if (!evidence) return leave;
  const names = await namesOf(deps).catch(() => null);
  if (!names) return leave;
  const t0 = now();
  const title = await readName(card, deps);
  timingsMs.title = now() - t0;
  const named = title.matches[0];
  if (!named || named.score < GOOD_NAME) return leave;
  const printings = await deps.lookup.printingsByName(named.name);
  // Does the picture back the title up (some printing of that card is among the closest pictures)?
  // Heavy glare can hide the art completely; then only a very clear title will do.
  const cardSim = Math.max(-1, ...printings.map((p) => evidence.sims.get(p.scryfallId) ?? -1));
  const pictured = cardSim >= ART_UNLIKE;
  if (!pictured && named.score < TITLE_ALONE) return leave;

  const t1 = now();
  const settles = (info: CollectorInfo) => !!info.lang && printings.some((p) => collectorScore(info, p) >= 1);
  const lines = await readBottomLines(card, deps, false, settles, true, 1, early);
  timingsMs.read = now() - t1;
  const read: ReadResult = { nameText: title.text, nameConfidence: title.confidence, ...lines, nameMatches: title.matches, upsideDown: false, card };
  const face = frontFace(named.name);
  const byCollector = await collectorPrinting(read, deps, face);
  const lang = read.collector.lang;
  if (!byCollector || !lang) return { why: 'unread', blank: !read.collector.collectorNumber && !read.collector.setCode && !lang, art, timingsMs };
  // The title reads as the English name, so a foreign language code was misread (or the line is someone else's).
  if (frontFace(byCollector.name) !== face || lang !== 'en') return { why: 'disagrees', art, timingsMs };
  // As in identifyQuick: a misread digit can name the card's other printing in the same set. The
  // picture tells them apart when it knows the card; otherwise there must be no such printing.
  if (pictured ? artFit(evidence.sims.get(byCollector.scryfallId), cardSim) < 0.5 : !clearOfSiblings(byCollector, printings, read.collector)) {
    return { why: 'disagrees', art, timingsMs };
  }
  const list = printings.some((p) => p.scryfallId === byCollector.scryfallId) ? printings : [byCollector, ...printings];
  const candidates = await rankPrintings(read, list, deps, byCollector, evidence);
  const best = candidates[0];
  if (best.printing.scryfallId !== byCollector.scryfallId) return { why: 'disagrees', art, timingsMs };
  const name: NameMatch = { name: best.printing.name, matchedFace: frontFace(best.printing.name), score: 1 };
  return { result: await settledOrAsk({ status: 'matched', best, candidates, name, lang, read: withoutCard(read), art, timingsMs }, read, deps, evidence), art, timingsMs };
}

/** Reading the card: the title, then the collector line, with the picture (if any) as a second opinion. */
async function identifyByReading(cardImg: RGBAImage, deps: RecognizerDeps, art?: ArtEvidence): Promise<ScanResult> {
  const t0 = now();
  const read = await readCard(cardImg, deps);
  const t1 = now();
  const readOut = withoutCard(read);
  const timingsMs: Record<string, number> = { read: t1 - t0 };

  let name: NameMatch | undefined = read.nameMatches[0];
  // A shaky title read that the picture agrees with: one of the close spellings is also one of
  // the closest pictures.
  if (art && (name?.score ?? 0) < GOOD_NAME) {
    const pictured = new Map(art.names.slice(0, 5).filter((n) => n.similarity >= 0.45).map((n) => [n.face, n] as const));
    const both = read.nameMatches.find((m) => m.score >= 0.5 && pictured.has(frontFace(m.name)));
    if (both) name = { ...both, score: Math.max(both.score, GOOD_NAME) };
  }
  let byCollector = await collectorPrinting(read, deps);
  let pinned: Printing | undefined;
  let byNumber = false;
  let numberDistance: number | undefined;
  if (!byCollector) {
    const found = await numberPrinting(read, deps);
    if (found) {
      byCollector = found.printing;
      byNumber = true;
      numberDistance = found.distance;
      if (found.sure) pinned = found.printing;
    }
  }
  let collectorAgrees = false;
  /** The title and the collector line read clearly as two different cards: only the picture can settle which. */
  let disagree: { pictureBacks: boolean } | undefined;
  if (byCollector) {
    // How well does the collector line's card fit what we read in the title bar?
    const face = byCollector.name.split(' // ')[0];
    const fit = Math.max(similarity(normalizeName(face), normalizeName(read.nameText)), similarity(normalizeName(byCollector.name), normalizeName(read.nameText)));
    const sameAsName = name && name.name === byCollector.name;
    if (sameAsName) collectorAgrees = true;
    else if (name && name.score >= GOOD_NAME && frontFace(name.name) !== face && fit < name.score) {
      // The title reads as one card, and better than as the collector line's card: one misread digit
      // names another card in the set ("158" for "155": Implement of Improvement for Implement of
      // Combustion), and names that share words fit each other well enough to look like a shaky read.
      // Go by whichever card the picture shows, and add it without asking only when the picture is clear.
      const seen = (f: string) => art?.names.find((n) => n.face === f)?.similarity ?? -1;
      const [byTitle, byLine] = [seen(frontFace(name.name)), seen(face)];
      if (byLine >= ART_LOOKS_LIKE && byLine - byTitle >= ART_MARGIN) {
        name = { name: byCollector.name, matchedFace: face, score: Math.max(fit, 0.6) };
        disagree = { pictureBacks: byLine >= ART_SURE };
      } else {
        disagree = { pictureBacks: byTitle >= ART_SURE && byTitle - byLine >= ART_MARGIN };
        byCollector = null;
        pinned = undefined;
      }
    } else if (byNumber && (!name || name.score < GOOD_NAME)) {
      // Number, set size and year agree, and the picture matches (`pinned`
      // when clearly). A shaky title read doesn't outvote that.
      name = { name: byCollector.name, matchedFace: face, score: Math.max(fit, 0.6) };
      collectorAgrees = !!pinned;
    } else if (fit >= 0.45 || !name || name.score < 0.55 || (name.score < GOOD_NAME && rarityAgrees(read.collector, byCollector))) {
      // A full set+number hit that also resembles the title (or beats an unreadable one).
      // Score reflects how well the title read agrees; the hit itself is trusted.
      name = { name: byCollector.name, matchedFace: face, score: Math.max(fit, 0.6) };
      collectorAgrees = fit >= 0.45 || (await looksLike(read, byCollector, deps, art));
    }
  }
  timingsMs.collector = now() - t1;

  if (!name || name.score < 0.55) {
    return { status: 'not-found', candidates: [], read: readOut, timingsMs };
  }

  const t2 = now();
  const rankName = async (cardName: string) => {
    let printings = await deps.lookup.printingsByName(cardName, { lang: read.collector.lang });
    if (byCollector && byCollector.name === cardName && !printings.some((p) => p.scryfallId === byCollector.scryfallId)) {
      printings = [byCollector, ...printings]; // e.g. a non-English printing
    }
    return rankPrintings(read, printings, deps, pinned ?? (byCollector?.name === cardName ? byCollector : undefined), art);
  };
  let candidates = await rankName(name.name);
  // The title said one card, the number another: trust whichever looks like the photo.
  if (byNumber && byCollector && byCollector.name !== name.name && numberDistance !== undefined) {
    const photo = imageHashes(read.card);
    const top = await Promise.all(candidates.slice(0, 4).map((c) => hashFor(c.printing, deps)));
    const d = Math.min(64, ...top.filter((h): h is ImageHashes => !!h).map((h) => imageDistance(h, photo)));
    if (d > numberDistance + 2) {
      const face = byCollector.name.split(' // ')[0];
      name = { name: byCollector.name, matchedFace: face, score: 0.6 };
      candidates = await rankName(byCollector.name);
    }
  }
  timingsMs.rank = now() - t2;
  const best = candidates[0];
  if (!best) return { status: 'not-found', candidates, name, read: readOut, timingsMs };
  const second = candidates[1];
  const clearPrinting = !second || best.score - second.score >= 0.2 || best.collectorScore >= 1;
  let goodName = name.score >= GOOD_NAME || collectorAgrees;
  // Before adding a card on the title alone, check it looks like the photo:
  // junk OCR from a non-English or worn title can spell some short real name.
  if (goodName && !collectorAgrees) {
    const sim = art?.sims.get(best.printing.scryfallId);
    if (sim !== undefined) goodName = sim >= ART_UNLIKE;
    else {
      const h = await hashFor(best.printing, deps);
      if (h && imageDistance(h, imageHashes(read.card)) > 28) goodName = false;
    }
  }
  if (disagree && !disagree.pictureBacks) goodName = false;
  const lang = cardLanguage(read, best.printing);
  const edition = goodName && lang ? await editionCheck(best, candidates, read, deps, art, true) : { settled: true };
  const status: ScanResult['status'] = goodName && clearPrinting && lang && edition.settled ? 'matched' : 'uncertain';
  return { status, best, candidates, name, lang, read: readOut, ...(edition.ask ? { ask: edition.ask } : {}), timingsMs };
}

/**
 * The card's language: as printed on the collector line, else English if the
 * title reads as the English name. When the title is unreadable yet the card
 * was identified some other way, it's most likely not in English, but we
 * can't tell which language, so the user is asked.
 */
function cardLanguage(read: ReadResult, p: Printing): string | undefined {
  // A foreign language code on a card whose title reads as the English name: the code was most
  // likely misread (see `foreign`), or the name is nearly the same in that language. Ask.
  if (foreign(read.collector.lang) && titleFit(read.nameText, p.name) >= TITLE_IS_ENGLISH) return undefined;
  if (read.collector.lang) return read.collector.lang;
  if (p.lang && p.lang !== 'en') return p.lang;
  return titleFit(read.nameText, p.name) >= 0.4 ? 'en' : undefined;
}

/** How well OCR'd title text (any of its lines) spells this card's name or one of its faces, 0..1. */
function titleFit(text: string, cardName: string): number {
  const names = [cardName, ...cardName.split(' // ')].map(normalizeName);
  const lines = [text, ...text.split('\n')].map(normalizeName).filter((l) => l.length >= 2);
  return Math.max(0, ...lines.flatMap((l) => names.map((n) => similarity(n, l))));
}

/** Convenience: camera frame in, result out. */
export async function scanFrame(frame: RGBAImage, deps: RecognizerDeps, guide?: Rect): Promise<ScanResult> {
  const { card, detection } = extractCard(frame, guide);
  const res = await identifyCard(card, deps);
  return { ...res, detection };
}

function withoutCard(r: ReadResult): Omit<ReadResult, 'card'> {
  const out: Partial<ReadResult> = { ...r };
  delete out.card;
  return out as Omit<ReadResult, 'card'>;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
