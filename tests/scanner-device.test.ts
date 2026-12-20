import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { centreDrift, detectHeld, growQuad, quadDrift, sceneChange, sceneThumb, sharpness } from "@/components/scanner/capture";
import { deviceNote } from "@/components/scanner/text";
import { artIndexIds } from "@/scanner/artindex";
import { DeviceCards, encodeDeviceCards, type DeviceCardRow } from "@/scanner/devicecards";
import { guideRect, type Quad } from "@/scanner/geometry";
import { identifyQuick, type RecognizerDeps } from "@/scanner/identify";
import { createRGBA, type RGBAImage } from "@/scanner/image";
import { detectCardAnywhere } from "@/scanner/locate";
import { NameIndex } from "@/scanner/names";
import type { CardLookup, Printing } from "@/scanner/lookup";
import type { OcrEngine, OcrOptions } from "@/scanner/ocr";
import { fakeCard, placeCard } from "./scanner-helpers";

// ---------------------------------------------------------------- the phone's own card list

/** Scryfall ids as the picture index stores them: 16 bytes each, rows sorted by id. */
const ID = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const idBytes = (ids: string[]) => Uint8Array.from(ids.flatMap((id) => id.replace(/-/g, "").match(/../g)!.map((b) => parseInt(b, 16))));

const row = (over: Partial<DeviceCardRow>): DeviceCardRow => ({
  oracleId: "o-sol",
  cardName: "Sol Ring",
  name: "Sol Ring",
  set: "c21",
  setName: "Commander 2021",
  collectorNumber: "263",
  lang: "en",
  rarity: "uncommon",
  finishes: ["nonfoil"],
  releasedAt: "2021-04-23",
  variantRank: 0,
  promo: false,
  ...over,
});

describe("the card list kept on the phone", () => {
  const rows: (DeviceCardRow | null)[] = [
    row({}),
    row({ set: "cmm", setName: "Commander Masters", collectorNumber: "410", releasedAt: "2023-08-04", finishes: ["nonfoil", "foil"], rarity: "mythic" }),
    null, // a picture the card database doesn't know
    row({ set: "cmm", setName: "Commander Masters", collectorNumber: "703", releasedAt: "2023-08-04", finishes: ["foil", "etched"], variantRank: 2 }),
    row({ set: "sld", setName: "Secret Lair Drop", collectorNumber: "1011★", releasedAt: "2022-01-01", lang: "ja", promo: true }),
    row({ oracleId: "o-delver", cardName: "Delver of Secrets // Insectile Aberration", name: "Delver of Secrets // Insectile Aberration", set: "isd", setName: "Innistrad", collectorNumber: "51", releasedAt: "2011-09-30", uniqueArt: true }),
    row({ oracleId: "o-rev", cardName: "Propaganda", name: "Propaganda // Propaganda", set: "sld", setName: "Secret Lair Drop", collectorNumber: "381", releasedAt: "2021-06-01" }),
  ];
  const ids = rows.map((_, i) => ID(i + 1));
  const cards = new DeviceCards(encodeDeviceCards(rows, "index-1", "2026-01-01T00:00:00Z").buffer as ArrayBuffer, idBytes(ids));

  it("is paired with its picture index and keeps every row's place", () => {
    expect(cards.header).toMatchObject({ count: rows.length, index: "index-1" });
    expect(cards.row(ids[3])).toBe(3);
    expect(cards.id(3)).toBe(ids[3]);
    expect(cards.row(ID(99))).toBe(-1);
    expect(cards.printing(2)).toBeNull();
  });

  it("gives back each printing as the card database describes it", () => {
    expect(cards.printing(1)).toMatchObject({
      scryfallId: ids[1],
      oracleId: "o-sol",
      name: "Sol Ring",
      set: "cmm",
      setName: "Commander Masters",
      collectorNumber: "410",
      lang: "en",
      rarity: "mythic",
      finishes: ["nonfoil", "foil"],
      releasedAt: "2023-08-04",
    });
    expect(cards.printing(3)).toMatchObject({ finishes: ["foil", "etched"], variantRank: 2 });
    expect(cards.printing(4)).toMatchObject({ lang: "ja", promo: true, collectorNumber: "1011★" });
    // Whether its artwork was printed only once (the old-frame quick path settles those by picture).
    expect(cards.printing(5)?.uniqueArt).toBe(true);
    expect(cards.printing(1)?.uniqueArt).toBe(false);
    expect(cards.printing(1)?.rarity).toBe("mythic");
    // A reversible card's printing keeps its own name.
    expect(cards.printing(6)?.name).toBe("Propaganda // Propaganda");
    // Images are addressed by id, so none need storing.
    expect(cards.printing(0)?.imageNormal).toContain(ids[0]);
  });

  it("finds a card's printings by name: regular ones first, newest first, in the asked language", async () => {
    const english = await cards.printingsByName("Sol Ring");
    expect(english.map((p) => `${p.set} ${p.collectorNumber}`)).toEqual(["cmm 410", "c21 263", "cmm 703"]);
    const japanese = await cards.printingsByName("sol ring", { lang: "ja" });
    expect(japanese.map((p) => p.collectorNumber)).toEqual(["1011★"]);
    // No printing in that language: every printing stands in, as on the server.
    expect((await cards.printingsByName("Sol Ring", { lang: "de" })).length).toBe(4);
    // Either face names a two-faced card.
    expect((await cards.printingsByName("Delver of Secrets")).map((p) => p.set)).toEqual(["isd"]);
    expect(await cards.printingsByName("Mind Stone")).toEqual([]);
  });

  it("finds a printing by its set and number, however they're written", async () => {
    expect((await cards.bySetAndNumber("CMM", "0410"))?.scryfallId).toBe(ids[1]);
    expect((await cards.bySetAndNumber("c21", "263"))?.scryfallId).toBe(ids[0]);
    expect(await cards.bySetAndNumber("c21", "999")).toBeNull();
    expect((await cards.byIds!([ids[5], ID(99), ids[0]])).map((p) => p.scryfallId).sort()).toEqual([ids[0], ids[5]]);
  });
});

describe("the files shipped to the phone", () => {
  const indexFile = path.join("scanner-data", "art-index.bin");
  const cardsFile = path.join("scanner-data", "art-cards.bin");

  it.skipIf(!fs.existsSync(indexFile) || !fs.existsSync(cardsFile))("are a pair: the card list describes this picture index, row for row", async () => {
    const { header, ids } = artIndexIds(new Uint8Array(fs.readFileSync(indexFile)).buffer as ArrayBuffer);
    const cards = new DeviceCards(new Uint8Array(fs.readFileSync(cardsFile)).buffer as ArrayBuffer, ids);
    expect(cards.header.index).toBe(header.builtAt);
    expect(cards.size).toBe(header.count);
    // A card everyone has, found by name and by its collector line.
    const sol = await cards.printingsByName("Sol Ring");
    expect(sol.length).toBeGreaterThan(20);
    // (A reversible printing is named "Sol Ring // Sol Ring".)
    expect(sol.every((p) => p.name.split(" // ")[0] === "Sol Ring" && p.lang === "en")).toBe(true);
    const c21 = await cards.bySetAndNumber("C21", "263");
    expect(c21).toMatchObject({ name: "Sol Ring", set: "c21" });
    expect(cards.row(c21!.scryfallId)).toBeGreaterThanOrEqual(0);
  });
});

// ---------------------------------------------------------------- the quick path

function fakeOcr(title: string, collector: string | string[], copyright = "") {
  const calls = { title: 0, collector: 0, copyright: 0 };
  const ocr: OcrEngine = {
    async recognize(_img, opts: OcrOptions) {
      const isCopyright = !!opts.whitelist?.includes("&") && !opts.whitelist.includes("'");
      const isCollector = !isCopyright && opts.whitelist?.includes("/") && !opts.whitelist.includes("a");
      if (isCollector) {
        const text = Array.isArray(collector) ? (collector[calls.collector] ?? "") : collector;
        calls.collector++;
        return { text, confidence: 80 };
      }
      if (isCopyright) calls.copyright++;
      else calls.title++;
      return { text: isCopyright ? copyright : title, confidence: 80 };
    },
    async terminate() {},
  };
  return { ocr, calls };
}

describe("identifyQuick (what the phone settles by itself)", () => {
  const p = (id: string, name: string, set: string, cn: string, over: Partial<Printing> = {}): Printing => ({
    scryfallId: id,
    name,
    set,
    setName: set.toUpperCase(),
    collectorNumber: cn,
    lang: "en",
    rarity: "rare",
    finishes: ["nonfoil", "foil"],
    imageNormal: `img:${id}`,
    releasedAt: "2021-04-23",
    ...over,
  });
  // Sol Ring twice with the same art and once with new art; Mind Stone; an old card with no collector line.
  const prints = [
    p("a", "Sol Ring", "c20", "252"),
    p("b", "Sol Ring", "c21", "263"),
    p("c", "Sol Ring", "cmm", "410"),
    p("j", "Sol Ring", "c21", "263", { lang: "ja" }),
    p("m", "Mind Stone", "c21", "250"),
    p("w", "Worship", "usg", "57", { releasedAt: "1998-10-12" }),
    // Older cards: art printed once; art shared by several printings (with a ★ foil and a List copy).
    p("cy", "Ashnod's Cylix", "all", "117", { releasedAt: "1996-06-10", uniqueArt: true }),
    p("i1", "Icy Manipulator", "leb", "249", { releasedAt: "1993-10-04" }),
    p("i2", "Icy Manipulator", "2ed", "249", { releasedAt: "1993-12-01" }),
    p("u1", "Undead Warchief", "scg", "78", { releasedAt: "2003-05-26" }),
    p("u2", "Undead Warchief", "tsb", "52", { releasedAt: "2006-10-06" }),
    p("u3", "Undead Warchief", "plst", "TSB-52", { releasedAt: "2020-03-13" }),
    p("u4", "Undead Warchief", "fdc", "131", { releasedAt: "2026-10-02" }),
    p("l1", "Lord of the Undead", "8ed", "141", { releasedAt: "2003-07-28" }),
    p("l2", "Lord of the Undead", "8ed", "141★", { releasedAt: "2003-07-28" }),
    p("l3", "Lord of the Undead", "10e", "155", { releasedAt: "2007-07-13" }),
    // A foil whose picture may not be recognised, with a second printing in the same set.
    p("x1", "Exhibition Tidecaller", "sos", "48", { releasedAt: "2026-04-24" }),
    p("x2", "Exhibition Tidecaller", "sos", "316", { releasedAt: "2026-04-24" }),
    p("g1", "Gandalf of the Secret Fire", "ltc", "507", { releasedAt: "2023-11-03", rarity: "mythic" }),
    p("g2", "Gandalf of the Secret Fire", "ltc", "508", { releasedAt: "2023-11-03", rarity: "mythic" }),
  ];
  const everyName = new NameIndex(new Set(prints.map((x) => x.name)));
  const lookup: CardLookup = {
    async printingsByName(name, opts) {
      const all = prints.filter((x) => x.name === name);
      const inLang = all.filter((x) => x.lang === (opts?.lang ?? "en"));
      return inLang.length ? inLang : all.filter((x) => x.lang === "en");
    },
    async bySetAndNumber(set, cn) {
      return prints.find((x) => x.lang === "en" && x.set === set.toLowerCase() && x.collectorNumber === cn) ?? null;
    },
    async byIds(ids) {
      return prints.filter((x) => ids.includes(x.scryfallId));
    },
  };
  const deps = (opts: { title?: string; collector?: string | string[]; copyright?: string; sims: Record<string, number>; names?: boolean }) => {
    const { ocr, calls } = fakeOcr(opts.title ?? "", opts.collector ?? "", opts.copyright);
    const d: RecognizerDeps = {
      ocr,
      names: opts.names ? everyName : () => Promise.reject(new Error("no list of every name here")),
      lookup,
      art: () => Object.entries(opts.sims).map(([id, similarity]) => ({ id, similarity })).sort((x, y) => y.similarity - x.similarity),
      loadImage: () => Promise.reject(new Error("the phone downloads no card images")),
    };
    return { d, calls };
  };
  const card = fakeCard(1, 630, 880);
  const solRing = { a: 0.8, b: 0.79, c: 0.55, m: 0.5 };

  it("settles a card when the picture names it and the collector line names one of its printings", async () => {
    const { d, calls } = deps({ collector: "263/300 R\nC21 • EN", sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.why).toBeUndefined();
    expect(out.result).toMatchObject({ status: "matched", lang: "en" });
    expect(out.result?.best?.printing.scryfallId).toBe("b");
    expect(calls).toEqual({ title: 0, collector: 1, copyright: 0 });
  });

  it("leaves a card whose picture isn't clear-cut, without reading anything", async () => {
    const { d, calls } = deps({ collector: "263/300 R\nC21 • EN", sims: { a: 0.56, m: 0.55, b: 0.54 } });
    const out = await identifyQuick(card, d);
    expect(out.result).toBeUndefined();
    expect(out.why).toBe("picture");
    expect(calls.collector).toBe(0);
  });

  it("leaves a card whose collector line didn't read, after one second go", async () => {
    const { d, calls } = deps({ collector: "", sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.why).toBe("unread");
    expect(out.blank).toBe(true);
    expect(out.art).toMatchObject({ name: "Sol Ring", sure: true });
    expect(calls.collector).toBe(2);
  });

  it("takes what a second crop of the collector line reads", async () => {
    const { d, calls } = deps({ collector: ["~~", "263/300 R\nC21 • EN"], sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.result?.best?.printing.scryfallId).toBe("b");
    expect(calls.collector).toBe(2);
  });

  it("never settles on the picture alone: a line without the language isn't enough", async () => {
    const { d } = deps({ collector: "263/300 R\nC21", sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.why).toBe("unread");
    // Part of a collector line was there: another frame may read all of it.
    expect(out.blank).toBe(false);
  });

  it("leaves a card when the collector line names a different card", async () => {
    const { d } = deps({ collector: "250/300 U\nC21 • EN", sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.result).toBeUndefined();
    expect(out.why).toBe("disagrees");
  });

  it("leaves a card when the line names a printing that doesn't look like the photo", async () => {
    // Reads as the new-art printing (c), but the photo shows the old art (a, b).
    const { d } = deps({ collector: "410/700 R\nCMM • EN", sims: { a: 0.8, b: 0.79, c: 0.3, m: 0.2 } });
    expect((await identifyQuick(card, d)).why).toBe("disagrees");
  });

  it("hands an old card on when nothing settles its edition (art printed more than once, no number read)", async () => {
    const { d, calls } = deps({ collector: "", title: "Worship", sims: { w: 0.8, m: 0.4 } });
    const out = await identifyQuick(card, d);
    expect(out.why).toBe("old-frame");
    // The bottom lines are looked at, but no title is read for a card that can't be settled anyway.
    expect(calls).toEqual({ title: 0, collector: 1, copyright: 1 });
  });

  it("doesn't read a card from before collector numbers whose art was printed more than once (nothing on it tells them apart)", async () => {
    const { d, calls } = deps({ collector: "", copyright: "© 1993 249/302", title: "Icy Manipulator", sims: { i1: 0.8, i2: 0.79, m: 0.4 } });
    const out = await identifyQuick(card, d);
    expect(out.why).toBe("old-frame");
    expect(calls).toEqual({ title: 0, collector: 0, copyright: 0 });
  });

  it("settles an old card whose artwork was printed only once, when the title reads as its English name", async () => {
    const { d, calls } = deps({ collector: "Illus. Mark Tedin", title: "Ashnod's Cylix  3", sims: { cy: 0.8, m: 0.45 } });
    const out = await identifyQuick(card, d);
    expect(out.result).toMatchObject({ status: "matched", lang: "en" });
    expect(out.result?.best?.printing.scryfallId).toBe("cy");
    // No copyright line needed: the picture names the edition.
    expect(calls.copyright).toBe(0);
  });

  it("leaves an old card whose title isn't the English name (its language must be asked)", async () => {
    const { d } = deps({ collector: "", title: "アシュノッドの", sims: { cy: 0.8, m: 0.45 } });
    expect((await identifyQuick(card, d)).why).toBe("old-frame");
  });

  it("leaves an old card when a modern collector line turns up (a reprint newer than the card list)", async () => {
    const { d } = deps({ collector: "117/300 R\nXYZ • EN", title: "Ashnod's Cylix", sims: { cy: 0.8, m: 0.45 } });
    const out = await identifyQuick(card, d);
    expect(out.result).toBeUndefined();
    expect(out.why).toBe("unread");
  });

  it("settles same-art printings by the copyright line's number and year", async () => {
    const sims = { u1: 0.8, u2: 0.79, u3: 0.79, u4: 0.78, m: 0.4 };
    const { d } = deps({ collector: "", copyright: "TM & © 1993-2003 Wizards of the Coast, Inc. 78/143", title: "Undead Warchief", sims });
    const out = await identifyQuick(card, d);
    expect(out.result).toMatchObject({ status: "matched", lang: "en" });
    expect(out.result?.best?.printing.scryfallId).toBe("u1");
    // The year must fit too: the same number from a line of another era settles nothing.
    const wrongYear = deps({ collector: "", copyright: "TM & © 2009 Wizards of the Coast 78/143", title: "Undead Warchief", sims });
    expect((await identifyQuick(card, wrongYear.d)).result).toBeUndefined();
  });

  it("doesn't pick between a printing and its ★ foil twin, which print the same line", async () => {
    const { d } = deps({ collector: "", copyright: "TM & © 1993-2003 Wizards of the Coast, Inc. 141/350", title: "Lord of the Undead", sims: { l1: 0.8, l2: 0.8, l3: 0.79 } });
    const out = await identifyQuick(card, d);
    expect(out.result).toBeUndefined();
  });

  it("reads the title of a card whose picture isn't sure, and settles it when the collector line names the same card", async () => {
    const sims = { x1: 0.45, m: 0.44, a: 0.43 };
    const { d, calls } = deps({ title: "Exhibition Tidecaller   7", collector: "R 0048\nSOS • EN", sims, names: true });
    const out = await identifyQuick(card, d, { readTitle: true });
    expect(out.result).toMatchObject({ status: "matched", lang: "en" });
    expect(out.result?.best?.printing.scryfallId).toBe("x1");
    expect(calls.title).toBeGreaterThan(0);
    // Without being asked to, it doesn't read anything.
    expect((await identifyQuick(card, deps({ title: "Exhibition Tidecaller", collector: "R 0048\nSOS • EN", sims, names: true }).d)).why).toBe("picture");
  });

  it("leaves a card when the title and the collector line name different cards", async () => {
    const { d } = deps({ title: "Exhibition Tidecaller", collector: "263/300 R\nC21 • EN", sims: { x1: 0.45, m: 0.44, a: 0.43 }, names: true });
    const out = await identifyQuick(card, d, { readTitle: true });
    expect(out.result).toBeUndefined();
  });

  it("without the picture's support, needs a clear title and a number no misread digit away from a twin", async () => {
    // Glare hides the art entirely: neither printing is among the closest pictures.
    const sims = { m: 0.45, a: 0.44 };
    const clear = deps({ title: "Exhibition Tidecaller", collector: "R 0048\nSOS • EN", sims, names: true });
    expect((await identifyQuick(card, clear.d, { readTitle: true })).result?.best?.printing.scryfallId).toBe("x1");
    // Gandalf's 507 is one digit from 508 in the same set: the picture would have to tell them apart.
    const twin = deps({ title: "Gandalf of the Secret Fire", collector: "M 0507\nLTC • EN", sims, names: true });
    expect((await identifyQuick(card, twin.d, { readTitle: true })).result).toBeUndefined();
  });

  it("can read the collector line while the picture is being looked at, and uses that read", async () => {
    const { d, calls } = deps({ collector: "263/300 R\nC21 • EN", sims: solRing });
    const out = await identifyQuick(card, d, { early: true });
    expect(out.result?.best?.printing.scryfallId).toBe("b");
    expect(calls.collector).toBe(1);
  });

  it("keeps a Japanese card's language when its title isn't the English name", async () => {
    const { d, calls } = deps({ title: "REORE -F57 72", collector: "263/300 R\nC21 • JP", sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.result).toMatchObject({ status: "matched", lang: "ja" });
    expect(out.result?.best?.printing.scryfallId).toBe("b");
    expect(calls.title).toBeGreaterThan(0);
  });

  it("doesn't believe a foreign-language code on a card whose title reads in English", async () => {
    // "EN" misread as "JP": the title settles that it isn't.
    const { d } = deps({ title: "Sol Ring", collector: "263/300 R\nC21 • JP", sims: solRing });
    const out = await identifyQuick(card, d);
    expect(out.result).toBeUndefined();
    expect(out.why).toBe("disagrees");
  });

  it("stops before reading when the caller has seen this card already", async () => {
    const { d, calls } = deps({ collector: "263/300 R\nC21 • EN", sims: solRing });
    const out = await identifyQuick(card, d, (art) => art?.names[0].face === "Sol Ring");
    expect(out.why).toBe("stopped");
    expect(out.art?.name).toBe("Sol Ring");
    expect(calls.collector).toBe(0);
  });
});

// ---------------------------------------------------------------- finding and judging live frames

/** A dark, slightly textured cloth with a card on it; `extra` paints anything else that's in view. */
function scene(W: number, H: number, truth: Quad, extra?: (x: number, y: number) => number | null, seed = 5): RGBAImage {
  const card = placeCard(fakeCard(seed, 630, 880), W, H, truth, [0, 0, 0]);
  const out = createRGBA(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const inCard = card.data[i] + card.data[i + 1] + card.data[i + 2] > 0;
      const v = extra?.(x, y) ?? 40 + ((x * 7 + y * 13) % 9);
      out.data[i] = inCard ? card.data[i] : v;
      out.data[i + 1] = inCard ? card.data[i + 1] : v;
      out.data[i + 2] = inCard ? card.data[i + 2] : v;
      out.data[i + 3] = 255;
    }
  }
  return out;
}
const worst = (found: Quad, truth: Quad) => Math.max(...found.map((q, i) => Math.hypot(q.x - truth[i].x, q.y - truth[i].y)));

describe("finding the card in a live frame", () => {
  const W = 540;
  const H = 960;

  it("finds a card that something clings to (a fingertip, lint on the cloth)", () => {
    const truth: Quad = [
      { x: 150, y: 300 },
      { x: 390, y: 300 },
      { x: 390, y: 636 },
      { x: 150, y: 636 },
    ];
    // A bright blob stuck to the card's right edge, and a tongue reaching in from the left.
    const clinging = (x: number, y: number) => {
      if (Math.hypot(x - 420, y - 560) < 36) return 200;
      if (x < 150 && y > 440 && y < 500) return 190;
      return null;
    };
    const det = detectCardAnywhere(scene(W, H, truth, clinging));
    expect(det).not.toBeNull();
    expect(worst(det!.quad, truth)).toBeLessThan(12);
  });

  it("still finds a clean card by its own outline", () => {
    const truth: Quad = [
      { x: 160, y: 280 },
      { x: 392, y: 286 },
      { x: 386, y: 611 },
      { x: 154, y: 605 },
    ];
    const det = detectCardAnywhere(scene(W, H, truth));
    expect(det).not.toBeNull();
    expect(worst(det!.quad, truth)).toBeLessThan(10);
  });

  it("doesn't take a note lying under the card for the card's bottom edge", () => {
    const guide = guideRect(W, H);
    // The card sits in the upper part of the guide; a paper note lies where the guide's bottom edge is.
    const w = guide.width * 0.9;
    const h = w * (88 / 63);
    const x0 = guide.x + (guide.width - w) / 2;
    const y0 = guide.y + guide.height * 0.03;
    const truth: Quad = [
      { x: x0, y: y0 },
      { x: x0 + w, y: y0 },
      { x: x0 + w, y: y0 + h },
      { x: x0, y: y0 + h },
    ];
    const noteTop = Math.round(guide.y + guide.height * 1.02);
    const note = (x: number, y: number) => (y >= noteTop && y < noteTop + 60 && x > guide.x - 10 && x < guide.x + guide.width + 10 ? 235 : null);
    const det = detectHeld(scene(W, H, truth, note), guide);
    expect(det.usedGuide).toBe(false);
    const bottom = Math.max(...det.quad.map((q) => q.y));
    expect(Math.abs(bottom - (y0 + h))).toBeLessThan(10);
  });
});

describe("judging live frames", () => {
  // A card with "print" where the title and the bottom lines are: fine vertical strokes.
  const card = fakeCard(3, 630, 880);
  for (let y = 0; y < card.height; y++) {
    const text = (y > card.height * 0.04 && y < card.height * 0.11) || y > card.height * 0.92;
    for (let x = 40; text && x < card.width - 40; x++) {
      const i = (y * card.width + x) * 4;
      card.data[i] = card.data[i + 1] = card.data[i + 2] = x % 6 < 2 ? 20 : 230;
    }
  }
  // The same card smeared sideways: a blurred frame.
  const blurred: RGBAImage = { width: card.width, height: card.height, data: new Uint8ClampedArray(card.data) };
  for (let y = 0; y < card.height; y++) {
    for (let x = 2; x < card.width - 2; x++) {
      const i = (y * card.width + x) * 4;
      for (let c = 0; c < 3; c++) blurred.data[i + c] = (card.data[i - 8 + c] + card.data[i - 4 + c] + card.data[i + c] + card.data[i + 4 + c] + card.data[i + 8 + c]) / 5;
    }
  }

  it("ranks a sharp frame of a card above a blurred one", () => {
    expect(sharpness(card)).toBeGreaterThan(sharpness(blurred));
  });

  const truth: Quad = [
    { x: 150, y: 300 },
    { x: 390, y: 300 },
    { x: 390, y: 636 },
    { x: 150, y: 636 },
  ];
  const withCard = scene(540, 960, truth);
  const nudged = scene(540, 960, truth.map((q) => ({ x: q.x + 6, y: q.y - 4 })) as Quad);
  const brighter: RGBAImage = { width: withCard.width, height: withCard.height, data: withCard.data.map((v, i) => (i % 4 === 3 ? v : Math.min(255, v + 12))) };
  const empty = scene(540, 960, [
    { x: -9, y: -9 },
    { x: -8, y: -9 },
    { x: -8, y: -8 },
    { x: -9, y: -8 },
  ]);

  it("tells a card lifted away from one merely nudged, or seen in changed light", () => {
    const a = sceneThumb(withCard);
    const gone = sceneChange(a, sceneThumb(empty));
    expect(sceneChange(a, sceneThumb(nudged))).toBeLessThan(gone / 3);
    expect(sceneChange(a, sceneThumb(brighter))).toBeLessThan(1);
    // The scan page's threshold (SCENE_CHANGED) sits between the two.
    expect(gone).toBeGreaterThan(6);
    expect(sceneChange(a, sceneThumb(nudged))).toBeLessThan(6);
  });

});

describe("a card's outline between frames", () => {
  const outer: Quad = [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 380 }, { x: 100, y: 380 }];
  const inner: Quad = [{ x: 108, y: 108 }, { x: 292, y: 108 }, { x: 292, y: 366 }, { x: 108, y: 366 }];

  it("calls a card still when the outline only switched between its edge and the frame inside its border", () => {
    expect(quadDrift(outer, inner, 250)).toBeGreaterThan(0.03);
    expect(centreDrift(outer, inner, 250)).toBeLessThan(0.02);
    const moved = outer.map((p) => ({ x: p.x + 12, y: p.y })) as Quad;
    expect(centreDrift(outer, moved, 250)).toBeGreaterThan(0.02);
  });

  it("grows an inner frame out to the card's edge, most at the bottom where the collector line is", () => {
    const grown = growQuad(inner);
    expect(grown[0].x).toBeLessThan(inner[0].x);
    expect(grown[0].y).toBeLessThan(inner[0].y);
    expect(grown[1].x).toBeGreaterThan(inner[1].x);
    expect(grown[2].y - inner[2].y).toBeGreaterThan(inner[0].y - grown[0].y);
    // Straight sides stay straight, and the middle barely moves.
    expect(grown[0].x).toBeCloseTo(grown[3].x, 6);
    expect(centreDrift(inner, grown, 250)).toBeLessThan(0.02);
  });
});

describe("what the settings sheet says about fast scanning", () => {
  it("says nothing before it's been tried, and explains each state after", () => {
    expect(deviceNote(undefined)).toBeNull();
    expect(deviceNote({ stage: "ready" })).toMatch(/on this phone/);
    expect(deviceNote({ stage: "fetching", loaded: 11_000_000, total: 22_300_000 })).toMatch(/11 of 22 MB/);
    expect(deviceNote({ stage: "starting" })).toMatch(/until it's done/);
    expect(deviceNote({ stage: "off", reason: "data-saver" })).toMatch(/Data saver/);
    expect(deviceNote({ stage: "off", reason: "anything else" })).toMatch(/read online/);
  });
});
