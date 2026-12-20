import { describe, expect, it } from "vitest";
import { combine, markersFor, pickedDecks, stillToGet } from "@/lib/deck/pack-list";

const c = (name: string, oracleText: string, typeLine = "Creature", keywords: string[] = []) => ({ name, oracleText, typeLine, keywords });

describe("game-night pack list", () => {
  it("finds the counters and markers a deck's cards call for", () => {
    const m = markersFor([
      c("Hardened Scales", "If one or more +1/+1 counters would be put on a creature you control, that many plus one are put on it instead.", "Enchantment"),
      c("Queen Marchesa", "When Queen Marchesa enters, you become the monarch.", "Legendary Creature", ["Deathtouch", "Haste"]),
      c("Undercity Informer", "Take the initiative.", "Creature"),
      c("Glistener Elf", "Infect", "Creature", ["Infect"]),
      c("Teferi, Hero of Dominaria", "+1: Draw a card.", "Legendary Planeswalker — Teferi"),
      c("Aether Hub", "When Aether Hub enters, you get {E}.", "Land"),
      c("Grizzly Bears", "", "Creature — Bear"),
      c("The Eldest Reborn", "(As this Saga enters...)", "Enchantment — Saga"),
    ]);
    expect(m.map((x) => x.label)).toEqual(["+1/+1 counters", "Poison counters", "Loyalty dice", "Energy", "The monarch", "The initiative and the Undercity", "Lore counters"]);
    expect(m.find((x) => x.label === "The monarch")?.cards).toEqual(["Queen Marchesa"]);
  });

  it("lists a token once for the evening, with each deck that makes it", () => {
    const out = combine(
      [
        { deckId: 1, deckName: "Korvold", items: [{ name: "Treasure", makers: ["Dockside Extortionist"] }, { name: "Food", makers: ["Gilded Goose"] }] },
        { deckId: 2, deckName: "Prosper", items: [{ name: "Treasure", makers: ["Pitiless Plunderer", "Smothering Tithe"] }] },
      ],
      (t) => t.name,
      (t) => ({ label: t.name }),
      (t) => t.makers,
    );
    expect(out.map((p) => [p.label, p.decks.map((d) => `${d.deckName}: ${d.cards.join("+")}`)])).toEqual([
      ["Treasure", ["Korvold: Dockside Extortionist", "Prosper: Pitiless Plunderer+Smothering Tithe"]],
      ["Food", ["Korvold: Gilded Goose"]],
    ]);
  });

  it("says what isn't in each deck yet", () => {
    const v = {
      commanderSlots: [{ state: "placed", quantity: 1 }],
      cards: [
        { state: "placed", quantity: 1, board: "main" },
        { state: "free", quantity: 2, board: "main" },
        { state: "shared", quantity: 1, board: "main" },
        { state: "other-deck", quantity: 1, board: "main" },
        { state: "not-owned", quantity: 3, board: "main" },
        { state: "not-owned", quantity: 1, board: "maybe" },
      ],
    };
    expect(stillToGet(v)).toEqual({ boxes: 3, otherDecks: 1, toGet: 3 });
  });

  it("reads the decks from the address, numbers only, each once, at most four", () => {
    expect(pickedDecks("3,7,x,3,-1,9,10,11")).toEqual([3, 7, 9, 10]);
    expect(pickedDecks(undefined)).toEqual([]);
    expect(pickedDecks(["1", "2"])).toEqual([1, 2]);
  });
});
