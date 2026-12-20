import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, decks, edhrecCache } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { buildDeck, edhrecFit, isFiller, offColour, scoreCandidate, type Candidate } from "@/lib/deck/build";
import { buildNote, checkCombosAfterBuild, comboPairs } from "@/lib/deck/build-notes";
import { landPlanText, landProfile, landScore, NONBASIC_OVER_BASIC, planLands, splitBasicsBySources } from "@/lib/deck/lands";
import { themeScore } from "@/lib/deck/themes";
import { deckStats } from "@/lib/deck/stats";
import { finishAnalysis } from "@/lib/deck/analysis";
import { createDeck, getDeck, rebuildDeck } from "@/lib/deck/store";
import type { BuildSettings } from "@/lib/deck/status";
import { cachedDeckCombos, deckKey } from "@/lib/spellbook/client";
import { commanderData, parseCommanderPage } from "@/lib/edhrec/client";
import type { FindMyCombosPage } from "@/lib/spellbook/parse";
import { card, deck } from "./deck-fixtures";
import { tempDb } from "./helpers";

/** A real card from the fixtures as a builder candidate. */
let n = 0;
function cand(name: string, over: Partial<Candidate> = {}): Candidate {
  const c = card(name);
  n += 1;
  return {
    oracleId: `${name}#${n}`,
    name: c.name,
    typeLine: c.typeLine,
    oracleText: c.oracleText,
    manaCost: c.manaCost ?? null,
    cmc: c.cmc,
    colorIdentity: c.colorIdentity,
    edhrecRank: c.edhrecRank ?? null,
    priceUsd: 1,
    gameChanger: c.gameChanger,
    available: 1,
    owned: 1,
    roles: [],
    theme: 0,
    ...over,
  };
}

/** Plain owned spells to fill a deck. */
function filler(count: number, colorIdentity: string, manaCost: string): Candidate[] {
  return Array.from({ length: count }, () => {
    n += 1;
    return {
      oracleId: `filler${n}`,
      name: `Filler ${n}`,
      typeLine: "Creature — Bear",
      oracleText: "",
      manaCost,
      cmc: 2,
      colorIdentity,
      edhrecRank: 9000,
      priceUsd: 1,
      available: 1,
      owned: 1,
      roles: [],
      theme: 0,
    };
  });
}

const names = (r: ReturnType<typeof buildDeck>) => new Set(r.cards.map((c) => c.name));

describe("the mana base", () => {
  it("reads what a land makes for this deck: fetch targets, restricted and paid mana, tapped or not", () => {
    expect(landProfile(card("Misty Rainforest"), "B").makes).toBe("");
    expect(landProfile(card("Misty Rainforest"), "UG").makes).toBe("UG");
    expect(landProfile(card("Sliver Hive"), "WB")).toMatchObject({ makes: "WB", restricted: true });
    expect(landProfile(card("Ancient Ziggurat"), "WB").restricted).toBe(true);
    expect(landProfile(card("Rupture Spire"), "UR").tapped).toBe(true);
    expect(landProfile(card("Scoured Barrens"), "WB")).toMatchObject({ makes: "WB", tapped: true });
    expect(landProfile(card("Godless Shrine"), "WB")).toMatchObject({ makes: "WB", tapped: false });
    expect(landProfile(card("Caves of Koilos"), "WB")).toMatchObject({ makes: "WB", tapped: false });
    expect(landProfile(card("Evolving Wilds"), "WB").tapped).toBe(true);
    expect(landProfile(card("Painted Bluffs"), "UR").paid).toBe(true);
    expect(landProfile(card("Archaeological Dig"), "UR").paid).toBe(true);
    expect(landProfile(card("Command Tower"), "WB")).toMatchObject({ makes: "WB", tapped: false, restricted: false, paid: false });
  });

  it("scores lands against a basic: untapped duals beat it, restricted, paid, tapped and off-colour lands don't", () => {
    const score = (name: string, id: string, inclusion = 0) => landScore(landProfile(card(name), id), id, inclusion);
    for (const good of ["Godless Shrine", "Caves of Koilos", "Command Tower"]) expect(score(good, "WB")).toBeGreaterThanOrEqual(NONBASIC_OVER_BASIC);
    for (const bad of ["Sliver Hive", "Ancient Ziggurat", "Misty Rainforest", "Rupture Spire", "Painted Bluffs", "Archaeological Dig", "Scoured Barrens"])
      expect(score(bad, "WB"), bad).toBeLessThan(NONBASIC_OVER_BASIC);
    // In mono-black a fetch for blue or green makes nothing; Sliver Hive's any colour is only for Slivers.
    expect(score("Misty Rainforest", "B")).toBeLessThan(0);
    expect(score("Sliver Hive", "B")).toBeLessThan(0);
    // A tapped dual most of the commander's decks play still gets in; a utility land EDHREC loves too.
    expect(score("Scoured Barrens", "WB", 0.1)).toBeGreaterThanOrEqual(NONBASIC_OVER_BASIC);
    expect(score("Bojuka Bog", "B", 0.35)).toBeGreaterThanOrEqual(NONBASIC_OVER_BASIC);
    expect(score("Bojuka Bog", "B", 0.1)).toBeLessThan(NONBASIC_OVER_BASIC);
  });

  it("builds the lands from what they do for the deck, then basics after the nonbasics' colours", () => {
    const lands = ["Sliver Hive", "Ancient Ziggurat", "Misty Rainforest", "Rupture Spire", "Painted Bluffs", "Scoured Barrens", "Godless Shrine", "Caves of Koilos", "Command Tower"].map((x) =>
      cand(x),
    );
    const pool = [...filler(45, "W", "{1}{W}"), ...filler(18, "B", "{1}{B}"), ...lands];
    const r = buildDeck({ commander: { name: "Test Commander", colorIdentity: "WB" }, pool, suggestUnowned: false });
    const got = names(r);
    for (const good of ["Godless Shrine", "Caves of Koilos", "Command Tower"]) expect(got.has(good), good).toBe(true);
    for (const bad of ["Sliver Hive", "Ancient Ziggurat", "Misty Rainforest", "Rupture Spire", "Painted Bluffs", "Scoured Barrens"]) expect(got.has(bad), bad).toBe(false);
    expect(r.counts.total).toBe(99);
    const plains = r.cards.find((c) => c.name === "Plains")!.quantity;
    const swamps = r.cards.find((c) => c.name === "Swamp")!.quantity;
    // White is most of the deck, so it gets most basics, and black still gets enough for its spells.
    expect(plains).toBeGreaterThan(swamps);
    expect(swamps + 3).toBeGreaterThanOrEqual(10);
  });

  it("doesn't play a fetch land for colours a mono-coloured deck doesn't have", () => {
    const pool = [...filler(63, "B", "{1}{B}"), cand("Misty Rainforest", { edhrec: { synergy: 0, inclusion: 0.11 } }), cand("Sliver Hive")];
    const r = buildDeck({ commander: { name: "Test", colorIdentity: "B" }, pool, suggestUnowned: false });
    expect(names(r).has("Misty Rainforest")).toBe(false);
    expect(names(r).has("Sliver Hive")).toBe(false);
    expect(r.cards.find((c) => c.name === "Swamp")!.quantity).toBe(36);
  });

  it("splits basics by the spells: a splash gets enough sources, a colour no spell uses gets none", () => {
    const spells = [...Array.from({ length: 50 }, () => ({ manaCost: "{1}{U}", cmc: 2 })), ...Array.from({ length: 8 }, () => ({ manaCost: "{2}{G}", cmc: 3 }))];
    const split = splitBasicsBySources(34, "UGR", spells, { R: 2 });
    expect(split.R).toBe(0);
    expect(split.U).toBeGreaterThan(split.G);
    expect(split.G).toBeGreaterThanOrEqual(8);
    expect(split.U + split.G + split.R).toBe(34);
  });
});

describe("land and ramp counts", () => {
  it("meets EDHREC's typical count halfway, takes a land off for every two extra ramp cards, and stays in 32 to 40", () => {
    expect(planLands(39, { typical: 33 }).lands).toBe(36);
    expect(planLands(39, { typical: 35, ramp: 14, rampTarget: 10 }).lands).toBe(35);
    expect(planLands(37).lands).toBe(37);
    expect(planLands(42, { typical: 44 }).lands).toBe(40);
    expect(planLands(31, { typical: 28 }).lands).toBe(32);
    expect(landPlanText(planLands(39, { typical: 33 }), "Vivi Ornitier", 11)).toBe("36 lands and 11 ramp cards: your curve suggests 39, typical Vivi Ornitier decks run 33.");
  });

  it("keeps ramp to two over its target when other owned cards are left", () => {
    const pool = [
      ...["Sol Ring", "Arcane Signet", "Mind Stone", "Fellwar Stone", "Talisman of Dominance", "Llanowar Elves", "Birds of Paradise", "Elvish Mystic", "Sakura-Tribe Elder", "Cultivate", "Kodama's Reach", "Rampant Growth", "Farseek", "Nature's Lore", "Three Visits", "Wood Elves"].map((x) =>
        cand(x, { roles: ["ramp"], edhrec: { synergy: 0, inclusion: 0.5 } }),
      ),
      ...filler(70, "G", "{1}{G}"),
    ];
    const r = buildDeck({ commander: { name: "Test", colorIdentity: "BG" }, pool, suggestUnowned: false });
    expect(r.counts.roles.ramp).toBe(12);
  });

  it("the Overview's land advice meets EDHREC's typical count halfway too, so it agrees with the build", () => {
    const d = deck(["Atraxa, Praetors' Voice"], ["Sol Ring", "Arcane Signet", "Cultivate", "Counterspell", "Wrath of God", "Command Tower"], {
      basics: ["Plains", "Island", "Swamp", "Forest"],
      size: 100,
    });
    const plain = deckStats(d).landAdvice;
    const withTypical = deckStats(d, { typicalLands: 31 }).landAdvice;
    expect(plain.typical).toBeUndefined();
    expect(withTypical.typical).toBe(31);
    expect(withTypical.recommended).toBe(Math.round((plain.recommended + 31) / 2));
    expect(withTypical.summary).toMatch(/Typical decks for this commander on EDHREC run 31\.$/);
    // A number that can't be a land count is ignored.
    expect(deckStats(d, { typicalLands: 3 }).landAdvice).toEqual(plain);
    // The build keeps the typical count with its notes.
    const note = buildNote(
      { warnings: [], filler: 0, counts: { total: 99, owned: 99, toAcquire: 0, lands: 36, roles: {} } },
      { at: "t", commander: "Atraxa", plan: planLands(39, { typical: 33 }) },
    );
    expect(note.typicalLands).toBe(33);
  });
});

describe("two-card combos below Bracket 4", () => {
  const strong = { edhrecRank: 100, edhrec: { synergy: 0.5, inclusion: 0.6 } };
  const bg = { name: "Test", colorIdentity: "WB" };

  it("leaves out the lower-scoring piece, says so, and allows both at Bracket 4", () => {
    const pool = [cand("Exquisite Blood", strong), cand("Sanguine Bond", { ...strong, edhrec: { synergy: 0.3, inclusion: 0.4 } }), ...filler(80, "B", "{1}{B}")];
    const avoidCombos = comboPairs([]);
    const b3 = buildDeck({ commander: bg, pool, suggestUnowned: false, targetBracket: 3, avoidCombos });
    expect(names(b3).has("Exquisite Blood")).toBe(true);
    expect(names(b3).has("Sanguine Bond")).toBe(false);
    expect(b3.comboSkips).toEqual([{ name: "Sanguine Bond", with: "Exquisite Blood" }]);
    expect(b3.warnings).toContain("Left out Sanguine Bond: with Exquisite Blood it's a two-card combo, which Bracket 3 doesn't allow.");
    const b4 = buildDeck({ commander: bg, pool, suggestUnowned: false, targetBracket: 4, avoidCombos });
    expect(names(b4).has("Exquisite Blood") && names(b4).has("Sanguine Bond")).toBe(true);
  });

  it("counts the commander as a piece, keeps locked cards, and matches double-faced names on the front face", () => {
    const pool = [cand("Zealous Conscripts", strong), cand("Basalt Monolith", strong), cand("Rings of Brighthearth", strong), ...filler(80, "R", "{1}{R}")];
    const pairs = comboPairs([], { twoCardCombos: [["Kiki-Jiki, Mirror Breaker // Back Face", "Zealous Conscripts"]] });
    const r = buildDeck({ commander: { name: "Kiki-Jiki, Mirror Breaker", colorIdentity: "R" }, pool, suggestUnowned: false, targetBracket: 3, avoidCombos: pairs });
    expect(names(r).has("Zealous Conscripts")).toBe(false);
    expect(names(r).has("Basalt Monolith") !== names(r).has("Rings of Brighthearth")).toBe(true);
    const locked = buildDeck({
      commander: { name: "Kiki-Jiki, Mirror Breaker", colorIdentity: "R" },
      pool,
      suggestUnowned: false,
      targetBracket: 3,
      avoidCombos: pairs,
      locked: [{ oracleId: pool[0].oracleId, quantity: 1, acquire: null }],
    });
    expect(names(locked).has("Zealous Conscripts")).toBe(true);
  });

  it("uses Spellbook's cached answer and EDHREC's commander combos, but only combos that need Bracket 4", () => {
    const pairs = comboPairs(
      [
        { cards: ["A Card", "B Card"], result: "Infinite", bracketTag: "R" },
        { cards: ["Slow Card", "Clunky Card"], result: "Win", bracketTag: "C" },
        { cards: ["C Card", "D Card"], result: "Infinite", templates: ["Sacrifice outlet"] },
      ],
      { twoCardCombos: [["E Card", "F Card"]] },
    );
    const keys = pairs.map((p) => p.join("+"));
    expect(keys).toContain("A Card+B Card");
    expect(keys).toContain("E Card+F Card");
    expect(keys).toContain("Exquisite Blood+Sanguine Bond");
    expect(keys).not.toContain("Slow Card+Clunky Card");
    expect(keys).not.toContain("C Card+D Card");
  });
});

describe("scoring", () => {
  it("prefers EDHREC's lift when the page has it, discounting a high lift on few decks", () => {
    expect(edhrecFit({ synergy: 0.57, inclusion: 0.81, lift: 4, numDecks: 30000 })).toBe(1);
    expect(edhrecFit({ synergy: 0.28, inclusion: 0.7, lift: 2, numDecks: 30000 })).toBe(0.5);
    // Lift 26 on one deck of eight is chance.
    expect(edhrecFit({ synergy: 0.12, inclusion: 0.125, lift: 26.5, numDecks: 1 })).toBeLessThan(0.05);
    // No lift (an older cached page): synergy, as before.
    expect(edhrecFit({ synergy: 0.3, inclusion: 0.4 })).toBe(0.3);
  });

  it("pushes down cards that only help a colour the deck can't cast", () => {
    expect(offColour(card("Emerald Medallion"), "B")).toBe(true);
    expect(offColour(card("Emerald Medallion"), "BG")).toBe(false);
    expect(offColour(card("Oketra's Monument"), "B")).toBe(true);
    expect(offColour(card("Sol Ring"), "B")).toBe(false);
    const medallion = cand("Emerald Medallion");
    expect(scoreCandidate(medallion, false, "B")).toBeLessThan(scoreCandidate(medallion, false, "G") - 2);
  });

  it("counts filler: spells with no EDHREC play rate and no theme fit", () => {
    expect(isFiller({ theme: 0 })).toBe(true);
    expect(isFiller({ theme: 0, edhrec: { synergy: 0, inclusion: 0.005 } })).toBe(true);
    expect(isFiller({ theme: 0, edhrec: { synergy: 0, inclusion: 0.05 } })).toBe(false);
    expect(isFiller({ theme: 0.4 })).toBe(false);
    const pool = [...filler(30, "B", "{1}{B}"), ...filler(33, "B", "{B}").map((c) => ({ ...c, edhrec: { synergy: 0.1, inclusion: 0.2 } }))];
    const r = buildDeck({ commander: { name: "Test", colorIdentity: "B" }, pool, suggestUnowned: false });
    expect(r.filler).toBe(30);
  });
});

describe("theme fit", () => {
  it("doesn't credit loose matches", () => {
    expect(themeScore(card("Counterspell"), "plus-1-plus-1-counters")).toBe(0);
    expect(themeScore(card("Mana Sculpt"), "plus-1-plus-1-counters")).toBe(0);
    expect(themeScore(card("Anguished Unmaking"), "lands-matter")).toBe(0);
    expect(themeScore(card("Eldrazi Confluence"), "lands-matter")).toBe(0);
    expect(themeScore(card("Godless Shrine"), "lands-matter")).toBe(0);
    expect(themeScore(card("Naturalize"), "artifacts")).toBe(0);
    expect(themeScore(card("Naturalize"), "enchantress")).toBe(0);
    expect(themeScore(card("Bojuka Bog"), "reanimator")).toBe(0);
    expect(themeScore(card("Lightning Bolt"), "sacrifice")).toBe(0);
    // Lifelink fits lifegain, but it isn't a payoff.
    expect(themeScore(card("Vampire Nighthawk"), "lifegain")).toBe(0.4);
  });

  it("still credits the theme's own cards", () => {
    expect(themeScore(card("Hardened Scales"), "plus-1-plus-1-counters")).toBe(1);
    expect(themeScore(card("Doubling Season"), "plus-1-plus-1-counters")).toBeGreaterThan(0);
    expect(themeScore(card("Exploration"), "lands-matter")).toBe(1);
    expect(themeScore(card("Cultivate"), "lands-matter")).toBeGreaterThan(0);
    expect(themeScore(card("Soul Warden"), "lifegain")).toBe(1);
    expect(themeScore(card("Viscera Seer"), "sacrifice")).toBe(1);
    expect(themeScore(card("Entomb"), "reanimator")).toBeGreaterThan(0);
    expect(themeScore(card("Sol Ring"), "artifacts")).toBeGreaterThan(0);
  });
});

describe("EDHREC data", () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    land: 33,
    panels: { taglinks: [], combocounts: [{ value: "Vivi Ornitier + Quicksilver Elemental" }, { value: "A + B + C" }] },
    container: {
      json_dict: {
        card: { num_decks: 500 },
        cardlists: [{ tag: "topcards", cardviews: [{ name: "Curiosity", synergy: 0.57, lift: 3.31, num_decks: 400, potential_decks: 500 }] }],
      },
    },
    ...over,
  });

  it("reads lift, the typical land count and the commander's two-card combos", () => {
    const p = parseCommanderPage(raw())!;
    expect(p.cards[0]).toMatchObject({ name: "Curiosity", lift: 3.31, synergy: 0.57 });
    expect(p.lands).toBe(33);
    expect(p.twoCardCombos).toEqual([["Vivi Ornitier", "Quicksilver Elemental"]]);
  });

  describe("bracket pages", () => {
    let t: Awaited<ReturnType<typeof tempDb>>;
    beforeEach(async () => {
      t = await tempDb();
      process.env.EDHREC_ENABLED = "false";
    });
    afterEach(() => {
      t.cleanup();
      delete process.env.EDHREC_ENABLED;
    });
    const put = (db: Db, key: string, json: unknown) => db.insert(edhrecCache).values({ key, json: JSON.stringify(json), fetchedAt: new Date().toISOString(), status: 200 });
    const all = raw({ land: 31 });
    const b3 = (decksCount: number) => {
      const r = raw({ land: 34 });
      r.container.json_dict.card.num_decks = decksCount;
      r.container.json_dict.cardlists[0].cardviews[0].name = "Brainstorm";
      return r;
    };

    it("uses the target bracket's page when it's cached with enough decks, else the all-brackets page", async () => {
      await put(t.db, "commanders/vivi-ornitier", all);
      await put(t.db, "commanders/vivi-ornitier/upgraded", b3(4000));
      await put(t.db, "commanders/vivi-ornitier/upgraded/spellslinger", b3(40));
      await put(t.db, "commanders/vivi-ornitier/spellslinger", all);
      const page = await commanderData(t.db, "Vivi Ornitier", { bracket: 3 });
      expect(page).toMatchObject({ bracketPage: "upgraded", lands: 34 });
      expect(page!.cards[0].name).toBe("Brainstorm");
      // Too few decks on the theme's bracket page.
      expect((await commanderData(t.db, "Vivi Ornitier", { bracket: 3, theme: "spellslinger" }))?.bracketPage).toBeUndefined();
      // Bracket 5 spans EDHREC's optimized and cEDH pages: the all-brackets page.
      expect((await commanderData(t.db, "Vivi Ornitier", { bracket: 5 }))?.lands).toBe(31);
      // Nothing cached for Bracket 2: the all-brackets page, without waiting on EDHREC.
      expect((await commanderData(t.db, "Vivi Ornitier", { bracket: 2 }))?.cards[0].name).toBe("Curiosity");
    });
  });
});

/* ----- The rebuild: combos, notes kept with the deck, the Spellbook check after the build ----- */

let fakeN = 0;
function fake(name: string, o: { type?: string; text?: string; ci?: string; cost?: string } = {}): ScryfallCard {
  fakeN += 1;
  const hex = fakeN.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `00000000-0000-4000-8000-${hex}`,
    oracle_id: `22222222-0000-4000-8000-${hex}`,
    name,
    lang: "en",
    released_at: "2024-01-01",
    layout: "normal",
    mana_cost: o.cost ?? "{1}{B}",
    cmc: 2,
    type_line: o.type ?? "Creature — Test",
    oracle_text: o.text ?? "",
    colors: [...(o.ci ?? "B")],
    color_identity: [...(o.ci ?? "B")],
    keywords: [],
    legalities: { commander: "legal" },
    games: ["paper"],
    set: "tst",
    set_name: "Test Set",
    set_type: "expansion",
    collector_number: String(fakeN),
    rarity: "rare",
    finishes: ["nonfoil"],
    edhrec_rank: 1000,
    prices: { usd: "0.50" },
    image_uris: { small: "s.jpg", normal: "n.jpg" },
  } as unknown as ScryfallCard;
}

describe("rebuildDeck", () => {
  const CARDS = [
    fake("Vampire Lord Test", { type: "Legendary Creature — Vampire", cost: "{2}{B}{B}" }),
    fake("Exquisite Blood", { type: "Enchantment", text: "Whenever an opponent loses life, you gain that much life." }),
    fake("Sanguine Bond", { type: "Enchantment", text: "Whenever you gain life, target opponent loses that much life." }),
    fake("Spellbook Piece One", { type: "Artifact" }),
    fake("Spellbook Piece Two", { type: "Artifact" }),
    fake("Swamp", { type: "Basic Land — Swamp", text: "({T}: Add {B}.)", cost: "" }),
    ...Array.from({ length: 40 }, (_, i) => fake(`Bat ${i}`)),
  ];
  const id = (name: string) => CARDS.find((c) => c.name === name)!.oracle_id!;
  let db: Db;
  let cleanup: () => void;
  beforeEach(async () => {
    process.env.EDHREC_ENABLED = "false";
    ({ db, cleanup } = await tempDb());
    await storeScryfallCards(db, CARDS);
    for (const c of CARDS.slice(1)) {
      if (c.name === "Swamp") continue;
      await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 1, source: "manual", addedAt: new Date().toISOString(), location: "Box" });
    }
  });
  afterEach(() => {
    cleanup();
    delete process.env.EDHREC_ENABLED;
  });

  it("builds Bracket 3 without a known two-card combo and keeps its notes with the deck", async () => {
    const d = await createDeck(db, { commanderOracleId: id("Vampire Lord Test"), status: "building" });
    const r = await rebuildDeck(db, d.id, { suggestUnowned: false });
    const v = (await getDeck(db, d.id))!;
    const main = new Set(v.cards.filter((c) => c.board === "main").map((c) => c.name));
    expect(main.has("Exquisite Blood") && main.has("Sanguine Bond")).toBe(false);
    expect(main.has("Exquisite Blood") || main.has("Sanguine Bond")).toBe(true);
    // The notes are on the deck as loaded later, not only in the response.
    const note = (v.deck.settings as BuildSettings).lastBuild!;
    expect(note.warnings).toEqual(r.warnings);
    expect(note.warnings.some((w) => /two-card combo, which Bracket 3 doesn't allow/.test(w))).toBe(true);
    expect(note.filler).toBe(r.filler);
    expect(note.filler).toBeGreaterThan(0);
    expect(note.lands).toMatch(/^\d+ lands and \d+ ramp cards?: your curve suggests \d+\.$/);
    expect(note.at).toBe(v.deck.updatedAt);
    // The Overview reads EDHREC's typical land count from the note.
    const withTypical = { ...v, deck: { ...v.deck, settings: { ...v.deck.settings, lastBuild: { ...note, typicalLands: 33 } } } };
    expect(finishAnalysis(withTypical, { source: "builtin", combos: [], near: [] }).stats.landAdvice.typical).toBe(33);
    expect(finishAnalysis(v, { source: "builtin", combos: [], near: [] }).stats.landAdvice.typical).toBeUndefined();
  });

  it("leaves out a combo Commander Spellbook found for the deck before, from the cache only", async () => {
    const d = await createDeck(db, { commanderOracleId: id("Vampire Lord Test"), status: "building" });
    const key = "spellbook/v2/find-my-combos/test";
    await db.insert(edhrecCache).values([
      { key: `spellbook/v2/deck/${d.id}`, json: key, fetchedAt: new Date().toISOString(), status: 0 },
      {
        key,
        json: JSON.stringify({ identity: "B", included: [], almostIncluded: [{ cards: ["Spellbook Piece One", "Spellbook Piece Two"], result: "Infinite mana", bracketTag: "R" }] }),
        fetchedAt: new Date().toISOString(),
        status: 200,
      },
    ]);
    expect((await cachedDeckCombos(db, d.id)).map((c) => c.cards)).toEqual([["Spellbook Piece One", "Spellbook Piece Two"]]);
    await rebuildDeck(db, d.id, { suggestUnowned: false });
    const main = new Set((await getDeck(db, d.id))!.cards.filter((c) => c.board === "main").map((c) => c.name));
    expect(main.has("Spellbook Piece One") && main.has("Spellbook Piece Two")).toBe(false);
    // At Bracket 4 both go in.
    await rebuildDeck(db, d.id, { suggestUnowned: false, targetBracket: 4 });
    const b4 = new Set((await getDeck(db, d.id))!.cards.filter((c) => c.board === "main").map((c) => c.name));
    expect(b4.has("Spellbook Piece One") && b4.has("Spellbook Piece Two")).toBe(true);
  });
});

describe("the Spellbook check after a build", () => {
  const PAGE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "spellbook-find-my-combos.json"), "utf8")) as FindMyCombosPage;
  const niv = () => deck(["Niv-Mizzet, Parun"], ["Curiosity", "Sol Ring", "Thassa's Oracle", "Demonic Consultation"], { basics: ["Island", "Swamp", "Mountain"] });
  const fetchImpl = async () => new Response(JSON.stringify(PAGE), { status: 200, headers: { "content-type": "application/json" } });
  let t: Awaited<ReturnType<typeof tempDb>>;
  beforeEach(async () => (t = await tempDb()));
  afterEach(() => t.cleanup());

  async function deckRow(note: BuildSettings["lastBuild"]) {
    const now = new Date().toISOString();
    const [d] = await t.db
      .insert(decks)
      .values({ name: "Niv", commanderOracleId: "x", colorIdentity: "UBR", status: "building", settings: { lastBuild: note }, createdAt: now, updatedAt: now })
      .returning();
    return d;
  }

  it("adds a two-card combo it finds to the build's notes, and the answer is then cached for the next rebuild", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    const d = await deckRow(buildNote({ warnings: [], filler: 3, counts: { total: 99, owned: 99, toAcquire: 0, lands: 36, roles: {} } }, { at, commander: "Niv-Mizzet, Parun" }));
    let task: Promise<unknown> | undefined;
    expect(checkCombosAfterBuild(t.db, d.id, 3, at, async () => niv(), { fetchImpl, background: (p) => ((task = p), true) })).toBe(true);
    await task;
    const [row] = await t.db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, d.id));
    const found = (row.settings as BuildSettings).lastBuild!.found!;
    expect(found.some((c) => c.includes("Curiosity"))).toBe(true);
    expect((await cachedDeckCombos(t.db, d.id)).length).toBeGreaterThan(0);
    expect(deckKey({ commanders: ["Niv-Mizzet, Parun"], main: [] })).toMatch(/^spellbook\//);
  });

  it("leaves a newer build's notes alone, and says nothing at Bracket 4", async () => {
    const d = await deckRow(buildNote({ warnings: [], filler: 0, counts: { total: 99, owned: 99, toAcquire: 0, lands: 36, roles: {} } }, { at: "newer", commander: "Niv" }));
    let task: Promise<unknown> | undefined;
    checkCombosAfterBuild(t.db, d.id, 3, "older", async () => niv(), { fetchImpl, background: (p) => ((task = p), true) });
    await task;
    checkCombosAfterBuild(t.db, d.id, 4, "newer", async () => niv(), { fetchImpl, background: (p) => ((task = p), true) });
    await task;
    const [row] = await t.db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, d.id));
    expect((row.settings as BuildSettings).lastBuild!.found).toBeUndefined();
  });
});
