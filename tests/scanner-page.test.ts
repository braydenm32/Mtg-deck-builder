import { describe, expect, it } from "vitest";
import { applyHomography, solveHomography, type Point, type Quad } from "@/scanner/geometry";
import { createRGBA, type RGBAImage } from "@/scanner/image";
import { findPageGrid, flattenCells, PAGE_LAYOUTS } from "@/scanner/page";
import { detailOf, EMPTY_DETAIL, lookAlikeTwin, pocketState, type PocketResult, upright, weakPrinting } from "@/scanner/page-scan";
import type { CandidateScore, ScanResult } from "@/scanner/identify";
import type { Printing } from "@/scanner/lookup";

/** A card with what a real one has a lot of: a black border, a busy picture and lines of text. */
function busyCard(seed: number, w = 252, h = 352): RGBAImage {
  const img = createRGBA(w, h);
  const border = Math.round(w * 0.045);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let v: [number, number, number] = [20, 20, 20];
      if (x >= border && y >= border && x < w - border && y < h - border) {
        const fx = x / w;
        const fy = y / h;
        v = [190, 160 + seed * 5, 120];
        if (fy > 0.11 && fy < 0.55 && fx > 0.08 && fx < 0.92) {
          const s = Math.sin((x * (seed + 3)) / 7) * Math.cos((y * (seed + 2)) / 5);
          v = [128 + 110 * s, 128 + 90 * Math.sin((x + y * (seed + 1)) / 6), 128 - 110 * s];
        } else if (Math.floor(y / 5) % 2 === 0 && (Math.floor(x / 4) + seed) % 3 !== 0) {
          v = [30, 30, 30]; // a line of text
        }
      }
      [img.data[i], img.data[i + 1], img.data[i + 2]] = v;
      img.data[i + 3] = 255;
    }
  }
  return img;
}

/**
 * A photo of a binder page: `cards` row by row (null for an empty pocket) in 70 x 96 pockets with
 * 63 x 88 cards, on a dark page, its outer corners at `page` in a `fw` x `fh` photo of a table.
 */
function pagePhoto(cards: (RGBAImage | null)[], cols: number, rows: number, fw: number, fh: number, page: Quad) {
  const PX = 70;
  const PY = 96;
  const W = cols * PX;
  const H = rows * PY;
  const toPage = solveHomography(page, [
    { x: 0, y: 0 },
    { x: W, y: 0 },
    { x: W, y: H },
    { x: 0, y: H },
  ]);
  const toPhoto = solveHomography([{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }], page);
  const out = createRGBA(fw, fh);
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      const p = applyHomography(toPage, { x: x + 0.5, y: y + 0.5 });
      const o = (y * fw + x) * 4;
      let v: [number, number, number] = [150, 120, 90]; // the table
      if (p.x >= -6 && p.y >= -6 && p.x < W + 6 && p.y < H + 6) {
        v = [38, 38, 44]; // the page
        const c = Math.floor(p.x / PX);
        const r = Math.floor(p.y / PY);
        const card = c >= 0 && r >= 0 && c < cols && r < rows ? cards[r * cols + c] : null;
        const u = (p.x - c * PX - 3.5) / 63;
        const t = (p.y - r * PY - 4) / 88;
        if (card && u >= 0 && t >= 0 && u < 1 && t < 1) {
          const j = (Math.floor(t * card.height) * card.width + Math.floor(u * card.width)) * 4;
          v = [card.data[j], card.data[j + 1], card.data[j + 2]];
        }
      }
      [out.data[o], out.data[o + 1], out.data[o + 2]] = v;
      out.data[o + 3] = 255;
    }
  }
  const cardCentre = (c: number, r: number): Point => applyHomography(toPhoto, { x: c * PX + 35, y: r * PY + 48 });
  return { photo: out, cardCentre, cardWidth: (63 / W) * Math.hypot(page[1].x - page[0].x, page[1].y - page[0].y) };
}

const centre = (q: Quad): Point => ({ x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4, y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4 });

describe("findPageGrid", () => {
  // Held at an angle: the far edge narrower than the near one, and turned a little.
  const tilted: Quad = [
    { x: 150, y: 120 },
    { x: 760, y: 150 },
    { x: 800, y: 1080 },
    { x: 90, y: 1060 },
  ];

  it("finds every pocket of a 3 x 3 page photographed at an angle", () => {
    const cards = Array.from({ length: 9 }, (_, i) => busyCard(i));
    const { photo, cardCentre, cardWidth } = pagePhoto(cards, 3, 3, 900, 1200, tilted);
    const grid = findPageGrid(photo, PAGE_LAYOUTS["9"]);
    expect(grid).not.toBeNull();
    expect(grid!.cells).toHaveLength(9);
    for (const cell of grid!.cells) {
      const truth = cardCentre(cell.col, cell.row);
      const got = centre(cell.quad);
      expect(Math.hypot(got.x - truth.x, got.y - truth.y) / cardWidth).toBeLessThan(0.06);
    }
  });

  it("still finds the grid with empty pockets, and the empty ones read as plain", () => {
    const cards = Array.from({ length: 9 }, (_, i) => (i === 2 || i === 4 ? null : busyCard(i)));
    const { photo, cardCentre, cardWidth } = pagePhoto(cards, 3, 3, 900, 1200, tilted);
    const grid = findPageGrid(photo, PAGE_LAYOUTS["9"]);
    expect(grid).not.toBeNull();
    const flat = flattenCells(photo, grid!);
    for (const [i, cell] of grid!.cells.entries()) {
      const truth = cardCentre(cell.col, cell.row);
      const got = centre(cell.quad);
      expect(Math.hypot(got.x - truth.x, got.y - truth.y) / cardWidth).toBeLessThan(0.06);
      const empty = cards[cell.row * 3 + cell.col] === null;
      expect(detailOf(flat[i]) < EMPTY_DETAIL).toBe(empty);
    }
  });

  it("numbers pockets from the page's top left when the page is photographed sideways", () => {
    // The page's top edge runs down the left of the photo (phone turned a quarter turn).
    const sideways: Quad = [
      { x: 80, y: 860 },
      { x: 80, y: 80 },
      { x: 1150, y: 80 },
      { x: 1150, y: 860 },
    ];
    const cards = Array.from({ length: 9 }, (_, i) => busyCard(i));
    const { photo, cardCentre, cardWidth } = pagePhoto(cards, 3, 3, 1200, 940, sideways);
    const grid = findPageGrid(photo, PAGE_LAYOUTS["9"]);
    expect(grid).not.toBeNull();
    expect(grid!.sideways).toBe(true);
    for (const cell of grid!.cells) {
      const truth = cardCentre(cell.col, cell.row);
      const got = centre(cell.quad);
      expect(Math.hypot(got.x - truth.x, got.y - truth.y) / cardWidth).toBeLessThan(0.06);
    }
  });

  it("finds nothing in a photo with no cards", () => {
    const { photo } = pagePhoto(Array(9).fill(null), 3, 3, 900, 1200, tilted);
    expect(findPageGrid(photo, PAGE_LAYOUTS["9"])).toBeNull();
  });
});

// ---------------------------------------------------------------- what a pocket's reading means

const printing = (id: string, name: string, set: string, collectorNumber: string) =>
  ({ scryfallId: id, oracleId: `o-${name}`, name, set, collectorNumber, lang: "en", finishes: ["nonfoil"] }) as unknown as Printing;
const cand = (p: Printing, artSimilarity?: number): CandidateScore => ({ printing: p, score: 1, collectorScore: 1, artSimilarity }) as CandidateScore;

function scan(over: Partial<Record<string, unknown>>): ScanResult {
  const best = cand(printing("a", "Wurmcoil Engine", "som", "223"), 0.8);
  return {
    status: "matched",
    best,
    candidates: [best],
    name: { name: "Wurmcoil Engine", score: 1 },
    lang: "en",
    art: { name: "Wurmcoil Engine", similarity: 0.8, margin: 0.3, sure: true },
    read: {},
    timingsMs: {},
    ...over,
  } as unknown as ScanResult;
}

describe("pocketState", () => {
  it("ticks a sure match", () => {
    expect(pocketState(scan({}))).toEqual({ state: "sure" });
  });

  it("calls a sure match's printing a guess when a same-number twin looks as alike (a prerelease promo, The List)", () => {
    const best = cand(printing("a", "Shadow of Mortality", "snc", "94"), 0.81);
    const promo = cand(printing("b", "Shadow of Mortality", "psnc", "94s"), 0.8);
    expect(pocketState(scan({ best, candidates: [best, promo] }))).toEqual({ state: "guessed", why: "printing" });
    const list = cand(printing("c", "Replicating Ring", "plst", "MOC-372"), 0.79);
    const ring = cand(printing("d", "Replicating Ring", "moc", "372"), 0.8);
    expect(lookAlikeTwin(scan({ best: ring, candidates: [ring, list] }))).toBe(true);
  });

  it("calls a The List copy a guess even when its picture scores a little lower", () => {
    const ima = cand(printing("a", "Bladewing the Risen", "ima", "193"), 0.88);
    const list = cand(printing("b", "Bladewing the Risen", "plst", "IMA-193"), 0.8);
    expect(pocketState(scan({ best: ima, candidates: [ima, list] }))).toEqual({ state: "guessed", why: "printing" });
  });

  it("calls the printing a guess when only a so-so picture picked it among the card's printings", () => {
    // Legion Vanguard: the Commander Masters reprint picked over the Modern Horizons 2 card it was.
    const cmm = { ...cand(printing("a", "Legion Vanguard", "cmm", "170"), 0.49), collectorScore: 0 };
    const mh2 = { ...cand(printing("b", "Legion Vanguard", "mh2", "90"), 0.39), collectorScore: 0 };
    const weak = scan({ best: cmm, candidates: [cmm, mh2], art: { name: "Legion Vanguard", similarity: 0.49, margin: 0.1, sure: false } });
    expect(weakPrinting(weak)).toBe(true);
    expect(pocketState(weak)).toEqual({ state: "guessed", why: "printing" });
    // The collector line backs it, or the picture is clear, or there's no other printing: sure.
    expect(weakPrinting({ ...weak, best: { ...cmm, collectorScore: 1 } })).toBe(false);
    expect(weakPrinting({ ...weak, art: { name: "Legion Vanguard", similarity: 0.8, margin: 0.3, sure: true } })).toBe(false);
    expect(weakPrinting({ ...weak, candidates: [cmm] })).toBe(false);
  });

  it("keeps a sure match when the same-number printing has clearly different art", () => {
    const best = cand(printing("a", "Wurmcoil Engine", "som", "223"), 0.8);
    const other = cand(printing("b", "Wurmcoil Engine", "sld", "223"), 0.4);
    expect(pocketState(scan({ best, candidates: [best, other] }))).toEqual({ state: "sure" });
  });

  it("guesses the printing when the card is confirmed by its picture and name but the printing is unsure", () => {
    expect(pocketState(scan({ status: "uncertain" }))).toEqual({ state: "guessed", why: "printing" });
  });

  it("asks about the card when the picture isn't sure, or names another card", () => {
    expect(pocketState(scan({ status: "uncertain", art: { name: "Wurmcoil Engine", similarity: 0.4, margin: 0.01, sure: false } }))).toEqual({ state: "ask", why: "card" });
    expect(pocketState(scan({ status: "uncertain", art: { name: "Filth", similarity: 0.7, margin: 0.2, sure: true } }))).toEqual({ state: "ask", why: "card" });
    expect(pocketState(scan({ status: "uncertain", name: { name: "Wurmcoil Engine", score: 0.8 } }))).toEqual({ state: "ask", why: "card" });
  });

  it("asks the language when it couldn't be told, and asks for anything not read", () => {
    expect(pocketState(scan({ status: "uncertain", lang: undefined }))).toEqual({ state: "ask", why: "language" });
    expect(pocketState(scan({ status: "not-found", best: undefined, candidates: [] }))).toEqual({ state: "ask", why: "unread" });
  });
});

describe("upright", () => {
  const cell = (row: number, col: number, upsideDown?: boolean): PocketResult => {
    const card = createRGBA(2, 1);
    card.data.set([1, 1, 1, 255, 2, 2, 2, 255]);
    return { row, col, quad: [], state: upsideDown === undefined ? "empty" : "sure", detail: 9, card, ...(upsideDown === undefined ? {} : { scan: scan({ read: { upsideDown } }) }) } as unknown as PocketResult;
  };

  it("numbers the pockets from the other corner when most cards were read upside down", () => {
    const cells = [cell(0, 0, true), cell(0, 1, true), cell(1, 0), cell(1, 1, false)];
    const out = upright(cells, { cols: 2, rows: 2 });
    expect(out.map((c) => [c.row, c.col, c.scan?.read.upsideDown])).toEqual([
      [0, 0, false],
      [0, 1, undefined],
      [1, 0, true],
      [1, 1, true],
    ]);
    // Each upside-down card's picture is turned the right way up; so is the empty pocket's.
    expect([...out[3].card.data.slice(0, 4)]).toEqual([2, 2, 2, 255]);
    expect([...out[1].card.data.slice(0, 4)]).toEqual([2, 2, 2, 255]);
    expect([...out[0].card.data.slice(0, 4)]).toEqual([1, 1, 1, 255]);
  });

  it("leaves an upright page as it is", () => {
    const cells = [cell(0, 0, false), cell(0, 1, true), cell(1, 0, false), cell(1, 1)];
    expect(upright(cells, { cols: 2, rows: 2 }).map((c) => [c.row, c.col])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);
  });
});

describe("detailOf", () => {
  it("is low for a plain pocket and high for a card", () => {
    const plain = createRGBA(630, 880);
    for (let i = 0; i < plain.data.length; i += 4) [plain.data[i], plain.data[i + 1], plain.data[i + 2], plain.data[i + 3]] = [40, 40, 46, 255];
    expect(detailOf(plain)).toBeLessThan(EMPTY_DETAIL);
    expect(detailOf(busyCard(1, 630, 880))).toBeGreaterThan(EMPTY_DETAIL);
  });
});
