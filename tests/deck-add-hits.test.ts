import { describe, expect, it } from "vitest";
import { hitOwned, orderHits, ownedText } from "@/components/deck/add-hits";
import type { OwnedRow } from "@/lib/deck/store";

/* The deck's add-a-card hits (src/components/deck/add-hits.ts): what you own, and owned cards first. */

describe("the deck's add-a-card hits", () => {
  // oracle id, copies, real copies, decks wanting it, copies placed per deck
  const rows = new Map<string, OwnedRow>([
    ["o-cult", ["o-cult", 2, 2, 1, [[3, 1]]]],
    ["o-rampant", ["o-rampant", 1, 1, 1, [[3, 1]]]],
    ["o-kodama", ["o-kodama", 1, 1, 1, [[7, 1]]]],
  ]);
  const own = (id: string) => hitOwned(rows.get(id), 7);

  it("says how many copies you own and how many no other deck holds", () => {
    expect(own("o-cult")).toEqual({ owned: 2, free: 1 });
    expect(own("o-rampant")).toEqual({ owned: 1, free: 0 });
    // This deck's own copy is free for it.
    expect(own("o-kodama")).toEqual({ owned: 1, free: 1 });
    expect(own("o-none")).toBeUndefined();
    expect(ownedText({ owned: 2, free: 1 })).toBe("own 2 · 1 free");
    expect(ownedText({ owned: 1, free: 0 })).toBe("own 1 · none free");
  });

  it("puts a name typed in full first, then cards with a free copy, then other owned cards, then the rest", () => {
    const hit = (oracleId: string, name: string) => ({ oracleId, name });
    const hits = [hit("o-cultivator", "Cultivator Colossus"), hit("o-rampant", "Cult Conscript"), hit("o-none", "Cultist"), hit("o-cult", "Cultivate")];
    expect(orderHits(hits, "cult", own).map((h) => h.oracleId)).toEqual(["o-cult", "o-rampant", "o-cultivator", "o-none"]);
    // Typing an unowned card's whole name puts it on top, so Enter adds what you typed.
    expect(orderHits(hits, "cultist ", own)[0].oracleId).toBe("o-none");
    // A name that only has the letters mid-word waits behind names that start with them, owned or not.
    const opt = [hit("o-kodama", "Smuggler's Copter"), hit("o-none", "Optimistic Scavenger"), hit("o-cult", "Glimpse the Optimal")];
    expect(orderHits(opt, "opt", own).map((h) => h.oracleId)).toEqual(["o-cult", "o-none", "o-kodama"]);
    // With nothing owned the search's own order stands.
    expect(orderHits(hits, "cult", () => undefined)).toEqual(hits);
  });
});
