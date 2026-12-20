import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, deckCards, meta } from "@/db/schema";
import { applyBulk, undoBulk } from "@/lib/collection/bulk";
import { repairDeckLinks, redeal } from "@/lib/collection/deck-claims";
import { importCollection, undoImport } from "@/lib/collection/import";
import { addPrinting, removeItem, sellItem, setQuantity } from "@/lib/collection/service";
import { addDeckCard, createDeck, getDeck } from "@/lib/deck/store";
import { seededDb } from "./helpers";

/**
 * A deck holding a copy keeps pointing at that stack (deck_cards.collection_item_id). When the stack
 * is removed, sold, counted down or dropped by an update import, the deck must stop claiming it:
 * it takes another free copy, or shows the card as missing. Undo gives the copy back.
 */

let db: Db;
let cleanup: () => void;
const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
let solOracle: string;
let commander: string;

beforeEach(async () => {
  ({ db, cleanup } = await seededDb());
  solOracle = (await db.select().from(cards).where(eq(cards.name, "Sol Ring")))[0].oracleId;
  commander = (await db.select().from(cards).where(eq(cards.name, "Korvold, Fae-Cursed King")))[0].oracleId;
});
afterEach(() => cleanup());

async function buildingDeckWithSol(name = "Korvold") {
  const deck = await createDeck(db, { commanderOracleId: commander, name, status: "building" });
  await addDeckCard(db, deck.id, solOracle);
  return deck.id;
}

/** The Sol Ring slot in a deck as the deck page shows it. */
async function solSlot(deckId: number) {
  const v = (await getDeck(db, deckId))!;
  const c = v.cards.find((x) => x.oracleId === solOracle)!;
  const [row] = await db.select().from(deckCards).where(eq(deckCards.id, c.id));
  return { state: c.state, itemId: row.collectionItemId, placed: v.progress.placed };
}

const stackIds = async () => new Set((await db.select({ id: collectionItems.id }).from(collectionItems)).map((r) => r.id));

describe("decks let go of copies that leave the collection", () => {
  it("removing the only stack shows the card as missing; putting it back with the deck gives it the copy again", async () => {
    const { itemId } = await addPrinting(db, { scryfallId: SOL, location: "Box A", tags: ["trade"] }, { source: "manual" });
    const deckId = await buildingDeckWithSol();
    expect(await solSlot(deckId)).toMatchObject({ state: "placed", itemId });

    const decks = await removeItem(db, itemId);
    expect(decks).toEqual([deckId]);
    const after = await solSlot(deckId);
    expect(after.state).not.toBe("placed");
    expect(after.itemId).toBeNull();

    // Undo (the card page re-adds the stack and names the decks that lost it).
    const back = await addPrinting(db, { scryfallId: SOL, location: "Box A", tags: ["trade"] }, { source: "manual" });
    await redeal(db, decks);
    expect(await solSlot(deckId)).toMatchObject({ state: "placed", itemId: back.itemId });
  });

  it("takes another free copy when there is one", async () => {
    const a = await addPrinting(db, { scryfallId: SOL, location: "Box A" }, { source: "manual" });
    const deckId = await buildingDeckWithSol();
    const held = (await solSlot(deckId)).itemId;
    const b = await addPrinting(db, { scryfallId: SOL, location: "Box B" }, { source: "manual" });
    await setQuantity(db, held!, 0);
    expect(await solSlot(deckId)).toMatchObject({ state: "placed", itemId: held === a.itemId ? b.itemId : a.itemId });
  });

  it("selling the last copy lets go; selling some keeps only the decks that still fit", async () => {
    const { itemId } = await addPrinting(db, { scryfallId: SOL, quantity: 2 }, { source: "manual" });
    const d1 = await buildingDeckWithSol("One");
    const d2 = await buildingDeckWithSol("Two");
    expect((await solSlot(d1)).itemId).toBe(itemId);
    expect((await solSlot(d2)).itemId).toBe(itemId);

    expect(await sellItem(db, itemId, 1, 2.5)).toBe(1);
    const held = [(await solSlot(d1)).itemId, (await solSlot(d2)).itemId];
    expect(held.filter((x) => x === itemId)).toHaveLength(1);
    expect(held.filter((x) => x === null)).toHaveLength(1);

    expect(await sellItem(db, itemId, 1, 2.5)).toBe(1);
    expect((await solSlot(d1)).itemId).toBeNull();
    expect((await solSlot(d2)).itemId).toBeNull();
  });

  it("counting a stack down below what decks hold re-deals them; counting it down within leaves them alone", async () => {
    const { itemId } = await addPrinting(db, { scryfallId: SOL, quantity: 4 }, { source: "manual" });
    const ids = [await buildingDeckWithSol("A"), await buildingDeckWithSol("B"), await buildingDeckWithSol("C")];
    expect(await setQuantity(db, itemId, 3)).toEqual([]);
    for (const id of ids) expect((await solSlot(id)).itemId).toBe(itemId);

    expect((await setQuantity(db, itemId, 1)).sort()).toEqual([...ids].sort());
    const held = await Promise.all(ids.map(async (id) => (await solSlot(id)).itemId));
    expect(held.filter((x) => x === itemId)).toHaveLength(1);
    expect(held.filter((x) => x === null)).toHaveLength(2);
  });

  it("an update import that drops the card lets go, and undoing the import gives it back", async () => {
    const v1 = "Name,Edition,Collector Number,Count,Foil\nSol Ring,c21,263,1,\nLightning Bolt,m10,146,1,foil\n";
    const v2 = "Name,Edition,Collector Number,Count,Foil\nLightning Bolt,m10,146,1,foil\n";
    await importCollection(db, { text: v1, online: false });
    const deckId = await buildingDeckWithSol();
    const held = (await solSlot(deckId)).itemId;
    expect(held).not.toBeNull();

    const s = await importCollection(db, { text: v2, mode: "update", online: false });
    expect(s.diff).toMatchObject({ removed: 1, decks: [deckId] });
    expect(await solSlot(deckId)).toMatchObject({ itemId: null });
    expect((await solSlot(deckId)).state).not.toBe("placed");

    expect(await undoImport(db, s.batchId)).toBeTruthy();
    expect(await solSlot(deckId)).toMatchObject({ state: "placed", itemId: held });
  });

  it("undoing an import lets go of copies the import had brought in", async () => {
    const s = await importCollection(db, { text: "Name,Edition,Collector Number,Count\nSol Ring,c21,263,1\n", online: false });
    const deckId = await buildingDeckWithSol();
    expect((await solSlot(deckId)).state).toBe("placed");
    expect(await undoImport(db, s.batchId)).toBeTruthy();
    const after = await solSlot(deckId);
    expect(after.itemId).toBeNull();
    expect(after.state).not.toBe("placed");
  });

  it("bulk remove takes another free copy, and its undo gives the old one back", async () => {
    const a = await addPrinting(db, { scryfallId: SOL, location: "Box A" }, { source: "manual" });
    const deckId = await buildingDeckWithSol();
    const b = await addPrinting(db, { scryfallId: SOL, location: "Box B" }, { source: "manual" });
    expect((await solSlot(deckId)).itemId).toBe(a.itemId);
    await applyBulk(db, [a.itemId], { kind: "remove" });
    expect((await solSlot(deckId)).itemId).toBe(b.itemId);
    await undoBulk(db);
    expect((await solSlot(deckId)).itemId).toBe(a.itemId);
  });

  it("an ordinary count change with no deck involved is one read and one write", async () => {
    const { itemId } = await addPrinting(db, { scryfallId: SOL, quantity: 2 }, { source: "manual" });
    const trips: string[] = [];
    const client = db.$client;
    const execute = client.execute.bind(client);
    const batch = client.batch.bind(client);
    client.execute = ((s: Parameters<typeof execute>[0]) => (trips.push("execute"), execute(s))) as typeof client.execute;
    client.batch = ((s: Parameters<typeof batch>[0], m?: Parameters<typeof batch>[1]) => (trips.push("batch"), batch(s, m))) as typeof client.batch;
    try {
      await setQuantity(db, itemId, 3);
    } finally {
      client.execute = execute;
      client.batch = batch;
    }
    // The read (stack + deck holders) and the write are a batch each; the activity log line is the third trip, as before.
    expect(trips.length).toBeLessThanOrEqual(3);
    const plan = await db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM deck_cards WHERE oracle_id = (SELECT oracle_id FROM collection_items WHERE id = ${itemId}) AND collection_item_id = ${itemId}`,
    );
    // Through an index either way: the card's (oracle) or, since batch 4, the copies' own.
    expect(plan.map((p) => p.detail).join(" | ")).toMatch(/deck_cards_(oracle|item)_idx/);
  });
});

describe("repairing decks that still point at removed copies", () => {
  it("lets go of links to stacks that are gone (or hold too many), deals those decks again, and runs once", async () => {
    const a = await addPrinting(db, { scryfallId: SOL, location: "Box A" }, { source: "manual" });
    const deckId = await buildingDeckWithSol();
    const b = await addPrinting(db, { scryfallId: SOL, location: "Box B" }, { source: "manual" });
    // As the old code left it: the stack is deleted, the deck still points at it.
    await db.delete(collectionItems).where(eq(collectionItems.id, a.itemId));
    expect(await stackIds()).not.toContain((await solSlot(deckId)).itemId);
    expect((await solSlot(deckId)).state).toBe("placed"); // the bug: the deck still says it's in hand

    expect(await repairDeckLinks(db)).toBe(1);
    expect(await solSlot(deckId)).toMatchObject({ state: "placed", itemId: b.itemId });

    // Recorded, so it doesn't run again.
    await db.delete(collectionItems).where(eq(collectionItems.id, b.itemId));
    expect(await repairDeckLinks(db)).toBeUndefined();
    expect((await db.select().from(meta).where(eq(meta.key, "repair:deck-links-1"))).length).toBe(1);
  });

  it("does nothing to a healthy database but record that it ran", async () => {
    await addPrinting(db, { scryfallId: SOL }, { source: "manual" });
    const deckId = await buildingDeckWithSol();
    const before = await solSlot(deckId);
    expect(await repairDeckLinks(db)).toBe(0);
    expect(await solSlot(deckId)).toEqual(before);
  });
});

describe("undoing a removal on the card page", () => {
  it("puts back every field the stack had (tags, for trade, what you paid, its note) and gives its deck the copy again", async () => {
    const { addRequestSchema } = await import("@/lib/collection/schemas");
    const { addEntries, readdRequest } = await import("@/lib/collection/readd");
    const { addCards } = await import("@/lib/collection/service");
    const { itemId } = await addPrinting(
      db,
      { scryfallId: SOL, quantity: 2, finish: "nonfoil", lang: "en", condition: "LP", location: "Trade binder", altered: true, signed: true, misprint: true, purchasePrice: 3.25, tags: ["trade", "lent to Sam"] },
      { source: "csv:moxfield" },
    );
    await db.update(collectionItems).set({ printingConfidence: "guessed", matchNote: "No #999 in C21; used #263" }).where(eq(collectionItems.id, itemId));
    const deckId = await buildingDeckWithSol();
    const [before] = await db.select().from(collectionItems).where(eq(collectionItems.id, itemId));

    const decks = await setQuantity(db, itemId, 0);
    expect(decks).toEqual([deckId]);
    // What the card page does on Undo, through the same request checks and mapping as the API.
    const req = addRequestSchema.parse(readdRequest(before, decks));
    const res = await addCards(db, addEntries(req.cards), { source: req.source });
    await redeal(db, req.reclaim ?? []);

    const [after] = await db.select().from(collectionItems).where(eq(collectionItems.id, res.added[0].itemId));
    const strip = ({ id: _id, addedAt: _at, batchId: _b, updatedAt: _u, ...rest }: typeof before) => (void _id, void _at, void _b, void _u, rest);
    expect(strip(after)).toEqual(strip(before));
    expect(await solSlot(deckId)).toMatchObject({ state: "placed", itemId: after.id });
  });
});
