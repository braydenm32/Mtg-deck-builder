import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, edhrecCache } from "@/db/schema";
import { importCollection } from "@/lib/collection/import";
import { readiness, readyReason, readyToBuild } from "@/lib/deck/ready";
import { addDeckCard, createDeck, placeCopies } from "@/lib/deck/store";
import { summarizePage } from "@/lib/deck/typical";
import { seededDb } from "./helpers";

const ATRAXA = "7e6b9b59-cd68-4e3c-827b-38833c92d6eb";

/** A commander page shaped like EDHREC's (only what the summary reads). */
function page(cards: [name: string, share: number][], extra: Record<string, unknown> = {}) {
  return {
    land: 36,
    basic: 30,
    nonbasic: 6,
    creature: 25,
    instant: 9,
    panels: { mana_curve: { "1": 8, "2": 12, "3": 10, "4": 8, "5": 4, "6": 2 } },
    bracket_counts: { "2": 100, "3": 300, "4": 600 },
    container: {
      json_dict: {
        card: { num_decks: 1000 },
        cardlists: [{ tag: "topcards", cardviews: cards.map(([name, share]) => ({ name, num_decks: Math.round(share * 1000), potential_decks: 1000 })) }],
      },
    },
    ...extra,
  };
}

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  await importCollection(db, { text: "1 Korvold, Fae-Cursed King\n1 Atraxa, Praetors' Voice\n1 Sol Ring\n2 Sakura-Tribe Elder\n1 Viscera Seer\n1 Lightning Bolt", online: false });
  const at = new Date().toISOString();
  await db.insert(edhrecCache).values([
    {
      key: "commanders/korvold-fae-cursed-king",
      json: JSON.stringify(page([["Sol Ring", 0.9], ["Sakura-Tribe Elder", 0.6], ["Viscera Seer", 0.5], ["Forest", 0.99], ["Dockside Extortionist", 0.4]])),
      fetchedAt: at,
      status: 200,
    },
    { key: "commanders/atraxa-praetors-voice", json: JSON.stringify(page([["Sol Ring", 0.9], ["Lightning Bolt", 0.1], ["Doubling Season", 0.5]])), fetchedAt: at, status: 200 },
  ]);
});
afterAll(() => cleanup());

describe("ready to build", () => {
  it("counts the cards of a top list you own, and those with a free copy", () => {
    const have = new Map([
      ["Sol Ring", { owned: 1, free: 0 }],
      ["Sakura-Tribe Elder", { owned: 2, free: 2 }],
      ["Fable of the Mirror-Breaker", { owned: 1, free: 1 }],
    ]);
    const r = readiness(["Sol Ring", "Sakura-Tribe Elder", "Fable of the Mirror-Breaker // Reflection of Kiki-Jiki", "Mana Crypt"], (n) => have.get(n));
    expect(r).toEqual({ top: 4, have: 3, free: 2 });
    expect(readyReason(r)).toBe("2 of the 4 cards its decks play most are free · 1 more in decks");
  });

  it("keeps the 100 most played cards of a page, basic lands left out", () => {
    const s = summarizePage(page([["Forest", 0.99], ["Sol Ring", 0.9], ["Viscera Seer", 0.5]]))!;
    expect(s.top).toEqual(["Sol Ring", "Viscera Seer"]);
    expect(s.typical).toMatchObject({ decks: 1000, lands: 36, basics: 30, nonbasics: 6, types: { creature: 25, instant: 9 }, brackets: { "3": 300 } });
    expect(s.typical.curve).toEqual([0, 8, 12, 10, 8, 4, 2, 0]);
    expect(summarizePage({ nothing: true })).toBeUndefined();
  });

  it("ranks owned commanders by free cards, leaving out copies a Building deck holds", async () => {
    const first = await readyToBuild(db);
    expect(first.list.map((c) => [c.name, c.free, c.have])).toEqual([
      ["Korvold, Fae-Cursed King", 3, 3],
      ["Atraxa, Praetors' Voice", 2, 2],
    ]);
    expect(first.list[0].reason).toBe("3 of the 4 cards its decks play most are free");
    // A page cached before summaries existed has its summary saved on first read.
    const [row] = await db.select({ summary: edhrecCache.summary }).from(edhrecCache).where(eq(edhrecCache.key, "commanders/korvold-fae-cursed-king"));
    expect(row.summary?.top).toHaveLength(4);

    // A Building deck takes the Sol Ring: it's no longer free for either commander.
    const deck = await createDeck(db, { commanderOracleId: ATRAXA, status: "building" });
    await addDeckCard(db, deck.id, "6ad8011d-3471-4369-9d68-b264cc027487");
    await placeCopies(db, deck.id);
    const after = await readyToBuild(db);
    // Atraxa's only copy now leads that deck, so it can't start another.
    expect(after.list.map((c) => [c.name, c.free, c.have])).toEqual([["Korvold, Fae-Cursed King", 2, 3]]);
    expect(after.list[0].reason).toBe("2 of the 4 cards its decks play most are free · 1 more in decks");
  });

  it("is kept until your copies or decks change", async () => {
    const kept = await readyToBuild(db);
    // The page going away isn't a change to your cards: the kept ranking still answers.
    await db.delete(edhrecCache).where(eq(edhrecCache.key, "commanders/korvold-fae-cursed-king"));
    expect((await readyToBuild(db)).list).toEqual(kept.list);
    // A change to your copies works it out again.
    await db.update(collectionItems).set({ quantity: 3 }).where(eq(collectionItems.oracleId, "e3afc704-220f-498f-9eaa-0821b17dc24c"));
    const again = await readyToBuild(db);
    expect(again.list).toEqual([]);
    expect(again.waiting).toBe(1);
  });
});
