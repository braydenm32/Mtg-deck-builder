import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, decks, printings } from "@/db/schema";
import { collectionTotals, matchingStackIds, parseFilters } from "@/lib/collection/query";
import { addCards } from "@/lib/collection/service";
import { seededDb } from "./helpers";

/*
 * is:free, is:indeck and deck:<name> in the Collection search, checked against a count by hand of
 * which stacks decks hold copies of: random stacks, random decks holding random parts of them.
 */

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
});
afterAll(() => cleanup());

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("searching for copies that are free or in a deck", () => {
  it("matches a count by hand", async () => {
    const r = rng(42);
    const ids = (await db.select({ id: printings.id, oracleId: printings.oracleId }).from(printings)).slice(0, 40);
    for (const p of ids) {
      await addCards(db, [{ identity: { scryfallId: p.id }, quantity: 1 + Math.floor(r() * 4), finish: "nonfoil", location: r() < 0.5 ? "Binder 2" : "" }], { source: "manual" });
    }
    const stacks = await db.select().from(collectionItems);
    const names = ["Krenko Mob", "Pod night", "Idea pile"];
    const deckIds: number[] = [];
    for (const name of names) {
      const [d] = await db.insert(decks).values({ name, commanderOracleId: ids[0].oracleId, status: name === "Idea pile" ? "idea" : "building", createdAt: "t", updatedAt: "t" }).returning();
      deckIds.push(d.id);
    }
    // Hand count: what each deck holds of each stack (never more than the stack has, as placeCopies keeps it).
    const held = new Map<number, number>();
    const inDeck = new Map<number, Set<string>>();
    for (const s of stacks) {
      let left = s.quantity;
      for (const [i, deckId] of deckIds.entries()) {
        if (names[i] === "Idea pile") {
          // An idea claims no copies: its card is listed without a stack.
          if (r() < 0.3) await db.insert(deckCards).values({ deckId, oracleId: s.oracleId, quantity: 1 });
          continue;
        }
        if (left > 0 && r() < 0.45) {
          const n = 1 + Math.floor(r() * left);
          left -= n;
          await db.insert(deckCards).values({ deckId, oracleId: s.oracleId, quantity: n, collectionItemId: s.id });
          held.set(s.id, (held.get(s.id) ?? 0) + n);
          inDeck.set(s.id, new Set([...(inDeck.get(s.id) ?? []), names[i]]));
        }
      }
    }
    const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
    const search = async (q: string) => sorted(await matchingStackIds(db, parseFilters({ q })));
    const all = stacks.map((s) => s.id);
    const free = all.filter((id) => (held.get(id) ?? 0) < stacks.find((s) => s.id === id)!.quantity);
    const indeck = all.filter((id) => held.has(id));
    // Some of each kind, or the test proves little.
    expect(free.length).toBeGreaterThan(3);
    expect(indeck.length).toBeGreaterThan(3);
    expect(all.filter((id) => held.has(id) && free.includes(id)).length).toBeGreaterThan(0);

    expect(await search("is:free")).toEqual(sorted(free));
    expect(await search("is:indeck")).toEqual(sorted(indeck));
    expect(await search("-is:indeck")).toEqual(sorted(all.filter((id) => !held.has(id))));
    expect(await search("not:free")).toEqual(sorted(all.filter((id) => !free.includes(id))));
    expect(await search("deck:krenko")).toEqual(sorted(all.filter((id) => inDeck.get(id)?.has("Krenko Mob"))));
    expect(await search('deck:"pod night"')).toEqual(sorted(all.filter((id) => inDeck.get(id)?.has("Pod night"))));
    expect(await search("deck:idea")).toEqual([]);
    const binder = new Set(stacks.filter((s) => s.location === "Binder 2").map((s) => s.id));
    expect(await search("deck:krenko loc:binder")).toEqual(sorted(all.filter((id) => inDeck.get(id)?.has("Krenko Mob") && binder.has(id))));
    // The totals line follows the same rule: the copies of the free stacks.
    const copies = stacks.filter((s) => free.includes(s.id)).reduce((n, s) => n + s.quantity, 0);
    expect((await collectionTotals(db, parseFilters({ q: "is:free" }))).copies).toBe(copies);
  });

  it("reads deck cards through the index on the copies they hold", async () => {
    const plan = await db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN SELECT dc.collection_item_id FROM deck_cards dc WHERE dc.collection_item_id IS NOT NULL`);
    expect(plan.map((p) => p.detail).join(" ")).toMatch(/deck_cards_item_idx/);
  });
});
