import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionEvents, collectionItems, deckCards, decks, meta, wants } from "@/db/schema";
import { collectionTotals } from "@/lib/collection/query";
import { addPrinting } from "@/lib/collection/service";
import { wholeCollectionTotals } from "@/lib/collection/summary";
import { planGive, type TradeStack } from "@/lib/collection/trade";
import { completeTrade, tradeStacks, undoTrade } from "@/lib/collection/trade-apply";
import { addWant } from "@/lib/collection/wants";
import { BadRequestError } from "@/lib/errors";
import { seededDb } from "./helpers";

/*
 * Completing a trade from the calculator: copies out and copies in as one write, decks letting go of
 * the copies given away, the want list ticked, a line in the activity log, and one Undo for all of it.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
const SOL_ORACLE = "6ad8011d-3471-4369-9d68-b264cc027487";

let db: Db;
let cleanup: () => void;
let bolt: string;
let seer: string;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  const named = async (name: string) => (await db.select({ id: cards.oracleId }).from(cards).where(eq(cards.name, name)))[0].id;
  bolt = await named("Lightning Bolt");
  seer = await named("Viscera Seer");
});
afterAll(() => cleanup());

describe("making a trade", () => {
  it("is one write out and in, and one Undo puts it back", async () => {
    const sol = await addPrinting(db, { scryfallId: SOL, quantity: 2, location: "Binder 1" }, { source: "manual" });
    const [deck] = await db.insert(decks).values({ name: "Krenko", commanderOracleId: seer, status: "building", createdAt: "t", updatedAt: "t" }).returning();
    await db.insert(deckCards).values({ deckId: deck.id, oracleId: SOL_ORACLE, quantity: 1, collectionItemId: sol.itemId, locked: true, addedBy: "user" });
    await addWant(db, bolt, 1);
    const before = await collectionTotals(db);
    await wholeCollectionTotals(db);

    // Count the writes: everything goes in one batch.
    const writes: string[] = [];
    const client = db.$client;
    const batch = client.batch.bind(client);
    client.batch = ((s: Parameters<typeof batch>[0], m?: Parameters<typeof batch>[1]) => {
      const text = (s as (string | { sql: string })[]).map((x) => (typeof x === "string" ? x : x.sql)).join("\n");
      if (/^\s*(insert|update|delete)/im.test(text)) writes.push(text);
      return batch(s, m);
    }) as typeof client.batch;
    let r;
    try {
      r = await completeTrade(db, { give: [{ itemId: sol.itemId, quantity: 2 }], get: [{ oracleId: bolt, quantity: 1 }, { oracleId: seer, quantity: 1 }], location: "Box T", note: "Sam" });
    } finally {
      client.batch = batch;
    }
    expect(r).toMatchObject({ gave: 2, got: 2, decks: [deck.id], wanted: [{ oracleId: bolt, quantity: 1 }] });
    const tradeWrite = writes.filter((w) => /delete from "collection_items"/i.test(w));
    expect(tradeWrite).toHaveLength(1);
    expect(tradeWrite[0]).toMatch(/insert into "collection_items"/i);
    expect(tradeWrite[0]).toMatch(/insert into "collection_events"/i);
    expect(tradeWrite[0]).toMatch(/insert into "meta"/i);

    // Out: the Sol Rings are gone, and the deck that held one shows it as missing.
    expect(await db.select().from(collectionItems).where(eq(collectionItems.oracleId, SOL_ORACLE))).toHaveLength(0);
    const [slot] = await db.select().from(deckCards).where(eq(deckCards.oracleId, SOL_ORACLE));
    expect(slot.collectionItemId).toBeNull();
    // In: the cards you got, in their box, guessed from the name; off the want list.
    const inBox = await db.select().from(collectionItems).where(eq(collectionItems.location, "Box T"));
    expect(inBox.map((s) => [s.oracleId, s.quantity, s.source]).sort()).toEqual([[bolt, 1, "trade"], [seer, 1, "trade"]].sort());
    expect(await db.select().from(wants)).toHaveLength(0);
    const events = await db.select().from(collectionEvents).where(eq(collectionEvents.kind, "trade"));
    expect(events.map((e) => e.quantity).sort()).toEqual([-2, 1, 1]);
    expect(events.every((e) => e.detail === "with Sam")).toBe(true);
    expect(await wholeCollectionTotals(db)).toEqual(await collectionTotals(db));

    // Undo: as it was, the deck takes its copy again.
    expect(await undoTrade(db)).toEqual({ gave: 2, got: 2 });
    const now = await collectionTotals(db);
    expect(now.copies).toBe(before.copies);
    const [back] = await db.select().from(collectionItems).where(eq(collectionItems.oracleId, SOL_ORACLE));
    expect(back).toMatchObject({ quantity: 2, location: "Binder 1", source: "manual" });
    expect((await db.select().from(deckCards).where(eq(deckCards.oracleId, SOL_ORACLE)))[0].collectionItemId).toBe(back.id);
    expect(await db.select().from(collectionItems).where(eq(collectionItems.location, "Box T"))).toHaveLength(0);
    expect((await db.select().from(wants))[0]).toMatchObject({ oracleId: bolt, quantity: 1 });
    expect(await db.select().from(meta).where(eq(meta.key, "trade:last"))).toHaveLength(0);
    expect(await wholeCollectionTotals(db)).toEqual(now);
    // Only once.
    expect(await undoTrade(db)).toBeUndefined();
  });

  it("refuses to give more copies than a stack has", async () => {
    const one = await addPrinting(db, { scryfallId: SOL, quantity: 1, location: "Box Z" }, { source: "manual" });
    await expect(completeTrade(db, { give: [{ itemId: one.itemId, quantity: 2 }], get: [], location: "" })).rejects.toBeInstanceOf(BadRequestError);
    expect((await db.select().from(collectionItems).where(eq(collectionItems.id, one.itemId)))[0].quantity).toBe(1);
  });

  it("gives from the for-trade copies first, then the ones no deck uses", async () => {
    const stacks = await tradeStacks(db, [SOL_ORACLE]);
    expect(stacks.length).toBeGreaterThan(0);
    const s = (id: number, free: number, quantity: number, forTrade = false): TradeStack => ({ id, oracleId: "x", setCode: "c21", collectorNumber: "1", finish: "nonfoil", location: "", quantity, free, forTrade, priceUsd: 1 });
    const list = [s(1, 0, 2), s(2, 1, 1), s(3, 2, 2, true)].sort((a, b) => Number(b.forTrade) - Number(a.forTrade) || b.free - a.free);
    expect(planGive(list, [{ oracleId: "x", quantity: 3 }])).toEqual({ give: [{ itemId: 3, quantity: 2 }, { itemId: 2, quantity: 1 }], short: [] });
    expect(planGive(list, [{ oracleId: "x", quantity: 1 }], { x: 1 }).give).toEqual([{ itemId: 1, quantity: 1 }]);
    expect(planGive(list, [{ oracleId: "x", quantity: 9 }]).short).toEqual(["x"]);
  });
});
