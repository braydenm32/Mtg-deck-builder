import { describe, expect, it } from "vitest";
import { identifyCard, identifyQuick, printedLine, type RecognizerDeps } from "@/scanner/identify";
import type { CardLookup, Printing } from "@/scanner/lookup";
import { NameIndex } from "@/scanner/names";
import type { OcrEngine, OcrOptions } from "@/scanner/ocr";
import { fakeCard } from "./scanner-helpers";

/**
 * Printings that share a picture (reprints, The List, promos): the scanner must never pick one of them
 * by a guess. Each case here added the wrong printing (or card) without asking on 20 Dec 2026.
 */

function fakeOcr(title: string, collector: string, copyright = "") {
  const ocr: OcrEngine = {
    async recognize(_img, opts: OcrOptions) {
      const isCopyright = !!opts.whitelist?.includes("&") && !opts.whitelist.includes("'");
      const isCollector = !isCopyright && opts.whitelist?.includes("/") && !opts.whitelist.includes("a");
      return { text: isCopyright ? copyright : isCollector ? collector : title, confidence: 80 };
    },
    async terminate() {},
  };
  return ocr;
}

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
  releasedAt: "2016-01-01",
  ...over,
});

const prints = [
  // The List copy prints the original's line ("ORI • EN 060/272"); From the Vault has the same art in another frame.
  p("j1", "Jace, Vryn's Prodigy // Jace, Telepath Unbound", "ori", "60", { illustrationId: "J", releasedAt: "2015-07-17", rarity: "mythic" }),
  p("j2", "Jace, Vryn's Prodigy // Jace, Telepath Unbound", "plst", "ori-60", { illustrationId: "J", releasedAt: "2023-05-08", rarity: "mythic", variantRank: 5 }),
  p("j3", "Jace, Vryn's Prodigy // Jace, Telepath Unbound", "v17", "12", { illustrationId: "J", releasedAt: "2017-11-24", rarity: "mythic", variantRank: 6 }),
  // The same art in Lorwyn (2003 frame, no collector line) and Conspiracy: Take the Crown (collector line).
  p("l1", "Lace with Moonglove", "lrw", "225", { illustrationId: "L", releasedAt: "2007-10-12", rarity: "common" }),
  p("l2", "Lace with Moonglove", "cn2", "184", { illustrationId: "L", releasedAt: "2016-08-26", rarity: "common" }),
  // Two cards of one cycle, three numbers apart.
  p("ic", "Implement of Combustion", "aer", "155", { illustrationId: "IC", releasedAt: "2017-01-20", rarity: "common" }),
  p("ii", "Implement of Improvement", "aer", "158", { illustrationId: "II", releasedAt: "2017-01-20", rarity: "common" }),
  // Fourth and Fifth Edition: the same art, frame and border; only the copyright year differs.
  p("b4", "Bird Maiden", "4ed", "177", { illustrationId: "B", releasedAt: "1995-04-01", rarity: "common" }),
  p("b5", "Bird Maiden", "5ed", "211", { illustrationId: "B", releasedAt: "1997-03-24", rarity: "common" }),
  // A prerelease promo: the same art and line, a date stamped on the art.
  p("g1", "Glint-Sleeve Siphoner", "aer", "62", { illustrationId: "G", releasedAt: "2017-01-20" }),
  p("g2", "Glint-Sleeve Siphoner", "paer", "62s", { illustrationId: "G", releasedAt: "2017-01-20", finishes: ["foil"], promo: true, variantRank: 14 }),
  // Legends (black border) and its Anthologies reprint (white border): the same art.
  p("o1", "Lady Orca", "leg", "241", { illustrationId: "O", releasedAt: "1994-06-01", rarity: "uncommon" }),
  p("o2", "Lady Orca", "ath", "65", { illustrationId: "O", releasedAt: "1998-11-16", rarity: "common" }),
];

/** What Scryfall's picture of each printing looks like: twins in the same frame look the same. */
const looks: Record<string, number> = { j1: 1, j2: 1, j3: 9, l1: 2, l2: 3, ic: 4, ii: 5, b4: 6, b5: 6, g1: 7, g2: 7, o1: 10, o2: 11 };

const lookup: CardLookup = {
  async printingsByName(name) {
    return prints.filter((x) => x.name === name);
  },
  async bySetAndNumber(set, cn) {
    return prints.find((x) => x.set === set.toLowerCase() && x.collectorNumber === cn) ?? null;
  },
  async byIds(ids) {
    return prints.filter((x) => ids.includes(x.scryfallId));
  },
};

function deps(opts: { title?: string; collector?: string; copyright?: string; sims?: Record<string, number>; phone?: boolean }): RecognizerDeps {
  return {
    ocr: fakeOcr(opts.title ?? "", opts.collector ?? "", opts.copyright),
    names: new NameIndex(new Set(prints.map((x) => x.name))),
    lookup,
    art: opts.sims ? () => Object.entries(opts.sims!).map(([id, similarity]) => ({ id, similarity })).sort((x, y) => y.similarity - x.similarity) : undefined,
    loadImage: opts.phone ? () => Promise.reject(new Error("the phone downloads no card images")) : async (url) => fakeCard(looks[url.slice(4)], 630, 880),
    hashCache: new Map(),
  };
}

const jace = { j1: 0.8, j2: 0.8, j3: 0.79 };

describe("twins: printings the camera can't tell apart", () => {
  it("knows what a List or promo copy prints on its collector line", () => {
    expect(printedLine(prints[1], prints)).toBe("ORI 60");
    expect(printedLine(prints[0], prints)).toBe("ORI 60");
    expect(printedLine(prints[10], prints)).toBe("AER 62");
    expect(printedLine(prints[2], prints)).toBe("V17 12");
  });

  it("asks between a card and its List copy, with the original first, on the server and on the phone", async () => {
    const collector = "060/272 M\nORI • EN";
    const server = await identifyCard(fakeCard(1, 630, 880), deps({ title: "Jace, Vryn's Prodigy", collector, sims: jace }));
    expect(server.best?.printing.scryfallId).toBe("j1");
    expect(server.status).toBe("uncertain");
    expect(server.ask).toBe("list");
    expect(server.candidates.map((c) => c.printing.scryfallId)).toContain("j2");

    const phone = await identifyQuick(fakeCard(1, 630, 880), deps({ collector, sims: jace, phone: true }));
    expect(phone.result?.best?.printing.scryfallId).toBe("j1");
    expect(phone.result?.status).toBe("uncertain");
    expect(phone.result?.ask).toBe("list");
  });

  it("asks between a card and its stamped promo copy", async () => {
    const phone = await identifyQuick(fakeCard(7, 630, 880), deps({ collector: "062/184 R\nAER • EN", sims: { g1: 0.8, g2: 0.8 }, phone: true }));
    expect(phone.result?.status).toBe("uncertain");
    expect(phone.result?.ask).toBe("promo");
    expect(phone.result?.best?.printing.scryfallId).toBe("g1");
  });

  it("doesn't ask about the List for a card printed in another language (the List is English only)", async () => {
    const res = await identifyCard(fakeCard(1, 630, 880), deps({ title: "ジェイス", collector: "060/272 M\nORI • JP", sims: jace }));
    expect(res.best?.printing.scryfallId).toBe("j1");
    expect(res.lang).toBe("ja");
    expect(res.ask).toBeUndefined();
    expect(res.status).toBe("matched");
  });

  it("goes by the collector line, not by which frame's picture matched a little better", async () => {
    // The Lorwyn picture matched better, but a Conspiracy line ("CN2 • EN") was read, and Lorwyn has none.
    const res = await identifyCard(fakeCard(3, 630, 880), deps({ collector: "W/ 2 C\nCN2 • EN", sims: { l1: 0.82, l2: 0.68 } }));
    expect(res.best?.printing.scryfallId).toBe("l2");
    expect(res.status).toBe("matched");
  });

  it("tells same-art reprints in different frames apart by how the whole card looks, when nothing reads", async () => {
    const res = await identifyCard(fakeCard(3, 630, 880), deps({ title: "Lace with Moonglove", sims: { l1: 0.82, l2: 0.68 } }));
    expect(res.best?.printing.scryfallId).toBe("l2");
    expect(res.status).toBe("matched");
  });

  it("asks which edition when reprints look the same and neither line nor year was read", async () => {
    const res = await identifyCard(fakeCard(6, 630, 880), deps({ title: "Bird Maiden", sims: { b4: 0.81, b5: 0.8 } }));
    expect(res.status).toBe("uncertain");
    expect(res.ask).toBe("edition");
  });

  it("takes the edition from the copyright year when it reads", async () => {
    const res = await identifyCard(fakeCard(6, 630, 880), deps({ title: "Bird Maiden", copyright: "Illus. © 1995 Kaja Foglio", sims: { b4: 0.8, b5: 0.81 } }));
    expect(res.best?.printing.scryfallId).toBe("b4");
    expect(res.status).toBe("matched");
  });

  it("doesn't trust a copyright year the picture argues with", async () => {
    // A Legends card whose "1994" read as "1998", Anthologies' year; its picture matched Legends' clearly better.
    const res = await identifyCard(fakeCard(10, 630, 880), deps({ title: "Lady Orca", copyright: "Illus. © 1998 Sandra Everingham", sims: { o1: 0.72, o2: 0.48 } }));
    expect(res.status === "matched" ? res.best?.printing.scryfallId : "asked").not.toBe("o2");
  });

  it("doesn't let one misread digit swap a clearly read card for its neighbour in the set", async () => {
    // "158" for "155": the line names Implement of Improvement; the title and the picture say Combustion.
    const collector = "158/184 C\nAER • EN";
    const res = await identifyCard(fakeCard(4, 630, 880), deps({ title: "Implement of Combustion", collector, sims: { ic: 0.86, ii: 0.4 } }));
    expect(res.best?.printing.name).toBe("Implement of Combustion");
    expect(res.status).toBe("matched");
    // Without the picture to settle it, the two readings disagree: ask.
    const blind = await identifyCard(fakeCard(4, 630, 880), deps({ title: "Implement of Combustion", collector }));
    expect(blind.status).toBe("uncertain");
    expect(blind.best?.printing.name).not.toBe("Implement of Improvement");
  });
});
