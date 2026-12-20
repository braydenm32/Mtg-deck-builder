import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { importCollection } from "@/lib/collection/import";
import { addDeckCard, createDeck } from "@/lib/deck/store";
import { addsMost, keepPreconCards, preconNames, preconsOwned, weigh } from "@/lib/deck/precon-owned";
import type { PreconSummary } from "@/lib/deck/precons";
import { seededDb } from "./helpers";

const card = (name: string, count = 1) => ({ name, count });
/** Two precons, as MTGJSON's deck files list them. */
const DECKS: Record<string, unknown> = {
  Graveyard_C99: { name: "Graveyard", code: "C99", type: "Commander Deck", releaseDate: "2099-01-01", commander: [card("Korvold, Fae-Cursed King")], mainBoard: [card("Sol Ring"), card("Viscera Seer"), card("Lightning Bolt"), card("Swamp", 30)] },
  Elves_C98: { name: "Elves", code: "C98", type: "Commander Deck", releaseDate: "2098-01-01", commander: [card("Grist, the Hunger Tide")], mainBoard: [card("Sakura-Tribe Elder"), card("Forest", 30)] },
};
const LIST: PreconSummary[] = [
  { fileName: "Graveyard_C99", name: "Graveyard", code: "C99", releaseDate: "2099-01-01" },
  { fileName: "Elves_C98", name: "Elves", code: "C98", releaseDate: "2098-01-01" },
];
const fetcher = async (url: string) => ({ data: DECKS[url.split("/").pop()!.replace(".json", "")] });

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  await importCollection(db, { text: "1 Sol Ring\n1 Viscera Seer\n1 Sakura-Tribe Elder\n1 Grist, the Hunger Tide\n10 Swamp", online: false });
});
afterAll(() => cleanup());

describe("what a precon adds to your collection", () => {
  it("counts cards you own, basic lands aside, and the open slots it fills", () => {
    const names = preconNames(DECKS.Graveyard_C99 as never);
    expect(names).toEqual(["Korvold, Fae-Cursed King", "Sol Ring", "Viscera Seer", "Lightning Bolt", "Swamp"]);
    const own = new Set(["Sol Ring", "Viscera Seer", "Swamp"]);
    expect(weigh(names, (n) => own.has(n), (n) => n === "Lightning Bolt")).toEqual({ cards: 4, owned: 2, fills: 1 });
  });

  it("works out the newest precons whose lists are kept, and names the one adding the most", async () => {
    // Nothing kept yet: nothing to say (the lists are fetched after the response).
    expect(await preconsOwned(db, LIST, { fetchMissing: false })).toEqual({});
    for (const p of LIST) await keepPreconCards(db, p.fileName, fetcher);
    // A deck of yours wants a Lightning Bolt it doesn't have.
    const deck = await createDeck(db, { commanderOracleId: "9ae669dd-7e60-4649-b96e-35da28be641a" });
    await addDeckCard(db, deck.id, "4457ed35-7c10-48c8-9776-456485fdf070");
    const owned = await preconsOwned(db, LIST, { fetchMissing: false });
    expect(owned).toEqual({ Graveyard_C99: { cards: 4, owned: 2, fills: 1 }, Elves_C98: { cards: 2, owned: 2, fills: 0 } });
    expect(addsMost(LIST, owned)).toEqual({ precon: LIST[0], added: 2 });
    expect(addsMost(LIST.slice(1), owned)).toBeUndefined();
  });

  it("gives a Collector's Edition its precon's numbers, without fetching its list again", async () => {
    const collector: PreconSummary = { fileName: "GraveyardCollectorSEdition_C99", name: "Graveyard Collector's Edition", code: "C99", releaseDate: "2099-01-01" };
    const asked: string[] = [];
    const owned = await preconsOwned(db, [collector, ...LIST], { fetcher: async (url) => (asked.push(url), fetcher(url)) });
    expect(owned.GraveyardCollectorSEdition_C99).toEqual(owned.Graveyard_C99);
    expect(asked).toEqual([]);
  });
});
