import { describe, expect, it } from "vitest";
import { copyLooks, hasAnyLook, lookLabel, looksLabel, printingLooks } from "@/lib/aesthetic/looks";
import { aestheticLabel, hasAesthetic, lookFit } from "@/lib/aesthetic/settings";
import { packId, packIds, searchCatalog, unpackId, unpackIds, type CatalogEntry } from "@/lib/aesthetic/art-tags";
import { buildDeck, lookFitOf, type Candidate, type Role } from "@/lib/deck/build";
import { toPrintingRow } from "@/lib/cards/rows";
import type { ScryfallCard } from "@/lib/scryfall/client";

describe("printing looks", () => {
  it("reads Scryfall's frame, border and finish fields", () => {
    expect(
      printingLooks({ set: "znr", full_art: true, border_color: "black", frame: "2015", finishes: ["nonfoil", "foil"], artist: "Johannes Voss" }),
    ).toEqual(["fullart", "foil", "artist:Johannes Voss"]);
    expect(printingLooks({ set: "sld", border_color: "borderless", frame: "2015", frame_effects: ["extendedart"], finishes: ["foil"] })).toEqual([
      "borderless",
      "extendedart",
      "foil",
      "secretlair",
    ]);
    expect(printingLooks({ set: "lea", frame: "1993", finishes: ["nonfoil"], artist: "Mark Poole" })).toEqual(["retro", "artist:Mark Poole"]);
    expect(printingLooks({ set: "cmm", frame: "2015", frame_effects: ["showcase"], finishes: ["nonfoil", "etched"], textless: true })).toEqual([
      "showcase",
      "foil",
      "etched",
      "textless",
    ]);
    // A double-faced card's artist is on its faces.
    expect(printingLooks({ set: "mid", frame: "2015", card_faces: [{ artist: "Chris Rahn" }, { artist: "Chris Rahn" }] })).toEqual(["artist:Chris Rahn"]);
  });

  it("keeps foil and etched only for a copy in that finish", () => {
    const looks = ["borderless", "foil", "etched"];
    expect(copyLooks(looks, "nonfoil")).toEqual(["borderless"]);
    expect(copyLooks(looks, "foil")).toEqual(["borderless", "foil"]);
    expect(copyLooks(looks, "etched")).toEqual(["borderless", "foil", "etched"]);
  });

  it("matches any of the wanted looks", () => {
    expect(hasAnyLook(["fullart"], ["fullart", "borderless"])).toBe(true);
    expect(hasAnyLook(["showcase"], ["fullart", "borderless"])).toBe(false);
    expect(hasAnyLook(["fullart"], [])).toBe(false);
  });

  it("names looks and artists", () => {
    expect(lookLabel("extendedart")).toBe("Extended art");
    expect(lookLabel("artist:Rebecca Guay")).toBe("Art by Rebecca Guay");
    expect(looksLabel(["fullart", "borderless"])).toBe("Full art or Borderless");
    expect(looksLabel(["fullart", "borderless", "artist:Rebecca Guay"])).toBe("Full art, Borderless or Rebecca Guay");
    expect(looksLabel(["fullart", "borderless", "showcase", "retro"])).toBe("Full art, Borderless or 2 more");
    expect(aestheticLabel({ looks: ["fullart"] })).toBe("Full art");
    expect(hasAesthetic({ looks: [] })).toBe(false);
    expect(hasAesthetic(null)).toBe(false);
    expect(lookFit({ looks: ["fullart"] }, ["fullart", "foil"])).toBe(1);
  });

  it("adds what the art shows: a tagged picture, on top of any looks", () => {
    expect(hasAesthetic({ tags: ["vampire"] })).toBe(true);
    expect(aestheticLabel({ tags: ["vampire", "full-moon"] })).toBe("Art: vampire or full moon");
    expect(aestheticLabel({ looks: ["borderless"], tags: ["skull"] })).toBe("Borderless · Art: skull");
    expect(lookFit({ tags: ["vampire"] }, [], true)).toBe(1);
    expect(lookFit({ tags: ["vampire"] }, ["fullart"], false)).toBe(0);
    expect(lookFit({ looks: ["fullart"], tags: ["vampire"] }, ["borderless"], true)).toBe(0);
    expect(lookFit({ looks: ["fullart"], tags: ["vampire"] }, ["fullart"], true)).toBe(1);
  });

  it("packs artwork IDs into 22 characters and back", () => {
    const ids = ["fb2b1ca2-7440-48c2-81c8-84da0a45a626", "00000000-0000-4000-8000-000000000001", "ffffffff-ffff-ffff-ffff-ffffffffffff"];
    for (const id of ids) {
      expect(packId(id)).toHaveLength(22);
      expect(unpackId(packId(id))).toBe(id);
    }
    expect(unpackIds(packIds(ids))).toEqual(ids);
    expect(unpackIds("")).toEqual([]);
  });

  it("searches art tags: exact name, then starts-with, then a word, most pictures first", () => {
    const list: CatalogEntry[] = [
      ["vampire-hunter", "vampire hunter", 300, []],
      ["vampire", "vampire", 700, ["vampires"]],
      ["blood", "blood", 900, ["bloody"]],
      ["moon", "moon", 725, []],
      ["blood-moon", "blood moon", 40, []],
    ];
    expect(searchCatalog(list, "vampire").map((e) => e[0])).toEqual(["vampire", "vampire-hunter"]);
    expect(searchCatalog(list, "moo").map((e) => e[0])).toEqual(["moon", "blood-moon"]);
    expect(searchCatalog(list, "bloody").map((e) => e[0])).toEqual(["blood"]);
    expect(searchCatalog(list, "").length).toBe(5);
  });

  it("stores looks and the artwork ID on each printing", () => {
    const row = toPrintingRow(
      {
        object: "card",
        id: "p1",
        oracle_id: "o1",
        name: "Swamp",
        lang: "en",
        layout: "normal",
        set: "unf",
        set_name: "Unfinity",
        collector_number: "238",
        rarity: "common",
        color_identity: [],
        legalities: {},
        full_art: true,
        border_color: "borderless",
        frame: "2015",
        finishes: ["nonfoil", "foil"],
        artist: "Adam Paquette",
        illustration_id: "33333333-0000-4000-8000-000000000001",
      } as ScryfallCard,
      "now",
    );
    expect(row?.looks).toEqual(["fullart", "borderless", "foil", "artist:Adam Paquette"]);
    expect(row?.illustrationId).toBe("33333333-0000-4000-8000-000000000001");
  });
});

let n = 0;
function card(over: Partial<Candidate> & { roles?: Role[] } = {}): Candidate {
  n += 1;
  return {
    oracleId: `o${n}`,
    name: `Card ${n}`,
    typeLine: "Creature — Vampire",
    oracleText: "",
    manaCost: "{1}{B}",
    cmc: 2,
    colorIdentity: "B",
    edhrecRank: 5000,
    priceUsd: 1,
    available: 1,
    owned: 1,
    roles: [],
    theme: 0.5,
    ...over,
  };
}

const commander = { name: "Edgar Markov", colorIdentity: "RWB" };
const label = "Full art";

describe("building around a look", () => {
  // 70 strong cards with plain copies, 40 weaker ones you hold full art.
  const plain = () => Array.from({ length: 70 }, () => card({ edhrec: { synergy: 0.3, inclusion: 0.4 }, look: { have: 0, any: 1 } }));
  const pretty = () => Array.from({ length: 40 }, () => card({ edhrec: { synergy: 0.05, inclusion: 0.1 }, look: { have: 1, any: 1 } }));

  it("uses your copy for cards you own and the best printing for cards to buy", () => {
    expect(lookFitOf({ owned: 1, look: { have: 0, any: 1 } })).toBe(0);
    expect(lookFitOf({ owned: 0, look: { have: 0, any: 1 } })).toBe(1);
    expect(lookFitOf({ owned: 0 })).toBe(0);
  });

  it("changes nothing without a look", () => {
    const pool = [...plain(), ...pretty()];
    const r = buildDeck({ commander, pool, suggestUnowned: false });
    const prettyIds = new Set(pool.slice(70).map((c) => c.oracleId));
    // The strong plain cards win: only a few weak full-art ones make it.
    expect(r.cards.filter((c) => prettyIds.has(c.oracleId)).length).toBeLessThan(10);
  });

  it("prefer: a small nudge, strong: cards in the look first", () => {
    const pool = [...plain(), ...pretty()];
    const prettyIds = new Set(pool.slice(70).map((c) => c.oracleId));
    const count = (r: ReturnType<typeof buildDeck>) => r.cards.filter((c) => prettyIds.has(c.oracleId)).length;
    const prefer = buildDeck({ commander, pool, suggestUnowned: false, aesthetic: { label, strength: "prefer" } });
    const strong = buildDeck({ commander, pool, suggestUnowned: false, aesthetic: { label, strength: "strong" } });
    expect(count(strong)).toBe(40);
    expect(count(prefer)).toBeLessThanOrEqual(count(strong));
    expect(strong.counts.total).toBe(99);
    const reason = strong.cards.find((c) => prettyIds.has(c.oracleId))!.reason;
    expect(reason).toContain("Full art");
    expect(strong.cards.find((c) => !prettyIds.has(c.oracleId) && !c.oracleId.startsWith("basic:"))!.reason).not.toContain("Full art");
  });

  it("only: nothing out of the look, but locked cards stay and basics fill the rest", () => {
    const pool = [...plain(), ...pretty()];
    const locked = pool[0];
    const prettyIds = new Set(pool.slice(70).map((c) => c.oracleId));
    const r = buildDeck({
      commander,
      pool,
      suggestUnowned: false,
      aesthetic: { label, strength: "only" },
      locked: [{ oracleId: locked.oracleId, quantity: 1, acquire: null }],
    });
    const spells = r.cards.filter((c) => !c.oracleId.startsWith("basic:"));
    expect(spells.every((c) => prettyIds.has(c.oracleId) || c.oracleId === locked.oracleId)).toBe(true);
    expect(spells.length).toBe(41);
    expect(r.counts.total).toBe(99);
  });

  it("only: suggests cards to buy that come in the look", () => {
    const pool = [
      ...Array.from({ length: 10 }, () => card({ look: { have: 1, any: 1 } })),
      ...Array.from({ length: 30 }, () => card({ owned: 0, available: 0, edhrec: { synergy: 0.4, inclusion: 0.5 }, look: { have: 0, any: 1 } })),
      ...Array.from({ length: 30 }, () => card({ owned: 0, available: 0, edhrec: { synergy: 0.6, inclusion: 0.7 }, look: { have: 0, any: 0 } })),
    ];
    const inLook = new Set(pool.filter((c) => c.look!.any === 1).map((c) => c.oracleId));
    const r = buildDeck({ commander, pool, aesthetic: { label, strength: "only" } });
    const buys = r.cards.filter((c) => c.acquire === "buy");
    expect(buys.length).toBe(30);
    expect(buys.every((c) => inLook.has(c.oracleId))).toBe(true);
    expect(r.upgrades.every((c) => inLook.has(c.oracleId))).toBe(true);
  });
});
