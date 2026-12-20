import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionEvents, collectionItems, deckCards, decks, printings } from "@/db/schema";
import { changeCopies } from "@/lib/collection/correct";
import { addCards } from "@/lib/collection/service";
import { BadRequestError } from "@/lib/errors";
import { seededDb } from "./helpers";

/*
 * Correcting copies after they were added: in place, merging into an identical stack, or splitting
 * some copies off, with decks keeping the copies they hold, a line in the activity log, and Undo
 * (the same change the other way) putting everything back.
 */

let db: Db;
let cleanup: () => void;
/** A card with at least two printings, and another card. */
let a: { oracleId: string; ids: string[] };
let other: string;
let otherOracle: string;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  // The fixture has one printing of each card: give the first one a second printing.
  const [p] = await db.select().from(printings).limit(1);
  const second = "00000000-0000-4000-8000-000000000312";
  await db.insert(printings).values({ ...p, id: second, setCode: "plst", setName: "The List", collectorNumber: "312" });
  a = { oracleId: p.oracleId, ids: [p.id, second] };
  [{ id: other, oracleId: otherOracle }] = await db.select({ id: printings.id, oracleId: printings.oracleId }).from(printings).where(sql`${printings.oracleId} != ${a.oracleId}`).limit(1);
});
afterAll(() => cleanup());
beforeEach(async () => {
  await db.delete(deckCards);
  await db.delete(decks);
  await db.delete(collectionItems);
  await db.delete(collectionEvents);
});

const add = async (printingId: string, quantity: number, more: { finish?: "nonfoil" | "foil"; location?: string; guessed?: boolean } = {}) => {
  const r = await addCards(
    db,
    [{ identity: { scryfallId: printingId }, quantity, finish: more.finish ?? "nonfoil", location: more.location ?? "Binder 1", printingConfidence: more.guessed ? "guessed" : undefined, matchNote: more.guessed ? "Only the name" : undefined }],
    { source: "manual" },
  );
  return r.added[0].itemId;
};
const stack = async (id: number) => (await db.select().from(collectionItems).where(eq(collectionItems.id, id)))[0];
const all = async () => db.select().from(collectionItems).orderBy(collectionItems.id);
/** A deck that holds `quantity` copies of a stack. */
const holdBy = async (itemId: number, quantity: number, name = "Deck") => {
  const [d] = await db.insert(decks).values({ name, commanderOracleId: otherOracle, status: "building", createdAt: "t", updatedAt: "t" }).returning();
  const [c] = await db.insert(deckCards).values({ deckId: d.id, oracleId: a.oracleId, quantity, collectionItemId: itemId, locked: true, addedBy: "user" }).returning();
  return c.id;
};
const holder = async (cardId: number) => (await db.select().from(deckCards).where(eq(deckCards.id, cardId)))[0];
/** Copies held of each stack never exceed what it has. */
const noOvercommit = async () => {
  const rows = await db.all<{ id: number; quantity: number; held: number }>(
    sql`SELECT ci.id, ci.quantity, SUM(dc.quantity) AS held FROM deck_cards dc JOIN collection_items ci ON ci.id = dc.collection_item_id GROUP BY ci.id`,
  );
  for (const r of rows) expect(Number(r.held)).toBeLessThanOrEqual(Number(r.quantity));
};

describe("correcting copies", () => {
  it("changes a whole stack in place: same stack, the deck keeps it, logged", async () => {
    const id = await add(a.ids[0], 2);
    const card = await holdBy(id, 2);
    const r = await changeCopies(db, id, { finish: "foil", condition: "lp" });
    expect(r).toMatchObject({ to: id, from: null, changed: 2, decks: [] });
    expect(await stack(id)).toMatchObject({ quantity: 2, finish: "foil", condition: "LP", location: "Binder 1" });
    expect((await holder(card)).collectionItemId).toBe(id);
    const [e] = await db.select().from(collectionEvents).where(eq(collectionEvents.kind, "change"));
    expect(e).toMatchObject({ kind: "change", quantity: 2, oracleId: a.oracleId });
    expect(e.detail).toBe("non-foil → foil · no condition → LP");
  });

  it("merges into an identical stack, and the deck follows its copies", async () => {
    const keep = await add(a.ids[1], 1);
    const wrong = await add(a.ids[0], 2);
    const card = await holdBy(wrong, 2);
    const r = await changeCopies(db, wrong, { printingId: a.ids[1] });
    expect(r).toMatchObject({ to: keep, from: null, changed: 2 });
    expect(await stack(wrong)).toBeUndefined();
    expect(await stack(keep)).toMatchObject({ quantity: 3, printingId: a.ids[1] });
    expect((await holder(card)).collectionItemId).toBe(keep);
    await noOvercommit();
  });

  it("splits some copies off: those that fit stay, the rest follow, and none is held twice", async () => {
    const id = await add(a.ids[0], 3);
    const two = await holdBy(id, 2, "Two");
    const r = await changeCopies(db, id, { lang: "ja" }, 1);
    expect(r.changed).toBe(1);
    expect(r.from).toBe(id);
    expect(r.to).not.toBe(id);
    expect(await stack(id)).toMatchObject({ quantity: 2, lang: "en" });
    expect(await stack(r.to)).toMatchObject({ quantity: 1, lang: "ja", location: "Binder 1", source: "manual" });
    expect((await holder(two)).collectionItemId).toBe(id);
    await noOvercommit();
  });

  it("lets go of a deck card that fits nowhere, and deals its deck again", async () => {
    const id = await add(a.ids[0], 4);
    const first = await holdBy(id, 2, "First");
    const second = await holdBy(id, 2, "Second");
    const r = await changeCopies(db, id, { proxy: true }, 1);
    // 3 left: one deck's 2 stay; the other's 2 don't fit in the 1 changed copy, so it lets go.
    expect(r.decks).toEqual([(await holder(second)).deckId]);
    expect((await holder(first)).collectionItemId).toBe(id);
    expect(await stack(id)).toMatchObject({ quantity: 3, proxy: false });
    expect(await stack(r.to)).toMatchObject({ quantity: 1, proxy: true });
  });

  it("settles a guessed printing, and Undo puts the guess back", async () => {
    const id = await add(a.ids[0], 2, { guessed: true });
    const r = await changeCopies(db, id, { printingId: a.ids[0] });
    expect(await stack(id)).toMatchObject({ printingConfidence: "exact", matchNote: "", quantity: 2 });
    expect((await db.select().from(collectionEvents).where(eq(collectionEvents.kind, "change")))[0].detail).toMatch(/^printing confirmed/);
    await changeCopies(db, r.to, r.before, r.changed);
    expect(await stack(id)).toMatchObject({ printingConfidence: "guessed", matchNote: "Only the name" });
  });

  it("undoes a merge by sending the change back", async () => {
    const keep = await add(a.ids[1], 1);
    const wrong = await add(a.ids[0], 2, { finish: "foil" });
    const before = await all();
    const r = await changeCopies(db, wrong, { printingId: a.ids[1], finish: "nonfoil" });
    expect(await all()).toHaveLength(1);
    const back = await changeCopies(db, r.to, r.before, r.changed);
    expect(back.from).toBe(keep);
    const after = await all();
    const shape = (rows: typeof after) => rows.map((x) => [x.printingId, x.finish, x.quantity, x.location]).sort();
    expect(shape(after)).toEqual(shape(before));
  });

  it("does nothing when nothing changes, and refuses another card's printing", async () => {
    const id = await add(a.ids[0], 1);
    expect((await changeCopies(db, id, { finish: "nonfoil" })).changed).toBe(0);
    expect(await db.select().from(collectionEvents)).toHaveLength(1); // the add only
    await expect(changeCopies(db, id, { printingId: other })).rejects.toBeInstanceOf(BadRequestError);
  });
});
