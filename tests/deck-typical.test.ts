import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { edhrecCache, type TypicalDeck } from "@/db/schema";
import { edhrecPage } from "@/lib/edhrec/client";
import { deckStats } from "@/lib/deck/stats";
import { typicalDeck } from "@/lib/deck/typical";
import { bracketLine, typicalAverage, typicalLine } from "@/lib/deck/typical-text";
import { deck } from "./deck-fixtures";
import { tempDb } from "./helpers";

/** Sheoldred, the Apocalypse's typical deck as EDHREC's page gave it on 20 Dec 2026. */
const SHEOLDRED: TypicalDeck = {
  decks: 13176,
  lands: 35,
  basics: 27,
  nonbasics: 8,
  types: { creature: 20, instant: 10, sorcery: 12, artifact: 14, enchantment: 7, planeswalker: 1, battle: 0 },
  curve: [1, 8, 16, 14, 12, 8, 2, 4],
  brackets: { "5": 2944, "4": 9305, "3": 474, "2": 453 },
};

/** A creature-heavy Golgari list: real cards, then Swamps and Forests to 100. */
const CREATURES = [
  "Birds of Paradise", "Llanowar Elves", "Elvish Mystic", "Eternal Witness", "Blood Artist", "Grizzly Bears", "Avenger of Zendikar", "Craterhoof Behemoth",
  "Massacre Wurm", "Meren of Clan Nel Toth", "Beast Whisperer", "Llanowar Visionary", "Gravecrawler", "Bloodghast", "Griselbrand", "Dryad Arbor",
];

describe("typical deck numbers", () => {
  it("says the typical deck and where yours differs most", () => {
    const entries = deck(["Korvold, Fae-Cursed King"], [...CREATURES, "Sol Ring", "Cultivate", "Demonic Tutor"], { basics: ["Swamp", "Forest"] });
    const s = deckStats(entries);
    const types = Object.fromEntries(Object.entries(s.types).map(([k, n]) => [k.toLowerCase(), n]));
    const line = typicalLine(SHEOLDRED, "Sheoldred, the Apocalypse", { lands: s.lands, types, averageManaValue: s.averageManaValue });
    expect(line).toMatch(/^Typical Sheoldred decks on EDHREC: 35 lands \(27 basic\), 20 creatures, 14 artifacts, 12 sorceries, 10 instants\./);
    // 80-odd lands and few spells: the land count and the missing artifacts are the biggest gaps.
    expect(s.types.Artifact).toBe(1);
    expect(line).toContain(`Yours has ${s.lands} lands and 1 artifact.`);
    // Close to typical: nothing to say about it.
    expect(typicalLine(SHEOLDRED, "Sheoldred", { lands: 36, types: { creature: 21, instant: 9, sorcery: 12, artifact: 13, enchantment: 7 }, averageManaValue: 3.3 })).toBe(
      "Typical Sheoldred decks on EDHREC: 35 lands (27 basic), 20 creatures, 14 artifacts, 12 sorceries, 10 instants.",
    );
    expect(typicalAverage(SHEOLDRED)).toBeCloseTo(3.23, 2);
  });

  it("says where the commander's decks sit by bracket, for the bracket you aim for", () => {
    expect(bracketLine(SHEOLDRED, 3)).toBe("Most of its decks on EDHREC are Bracket 4 (71%); 4% are Bracket 3, as you aim for.");
    expect(bracketLine(SHEOLDRED, 4)).toBe("Most of its decks on EDHREC are Bracket 4, as you aim for (71%).");
    expect(bracketLine({ ...SHEOLDRED, brackets: { "3": 10 } }, 3)).toBeUndefined();
  });
});

describe("page summaries", () => {
  let db: Db;
  let cleanup: () => void;
  beforeAll(async () => ({ db, cleanup } = await tempDb()));
  afterAll(() => cleanup());

  it("are saved with a commander page as it's fetched, and read without the page", async () => {
    const raw = {
      land: 35,
      basic: 27,
      nonbasic: 8,
      creature: 20,
      container: { json_dict: { card: { num_decks: 500 }, cardlists: [{ cardviews: [{ name: "Sol Ring", num_decks: 450, potential_decks: 500 }] }] } },
    };
    const fetchImpl = async () => new Response(JSON.stringify(raw), { status: 200 });
    await edhrecPage(db, "commanders/sheoldred-the-apocalypse", { fetchImpl });
    const [row] = await db.select({ summary: edhrecCache.summary }).from(edhrecCache);
    expect(row.summary?.top).toEqual(["Sol Ring"]);
    expect(await typicalDeck(db, "commanders/sheoldred-the-apocalypse")).toMatchObject({ decks: 500, lands: 35, basics: 27, types: { creature: 20 } });
    expect(await typicalDeck(db, "commanders/no-such-commander")).toBeUndefined();
  });
});
