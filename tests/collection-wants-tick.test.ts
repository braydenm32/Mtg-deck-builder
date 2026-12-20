import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { cards, collectionItems, wants } from "@/db/schema";
import { importCollection, undoImport } from "@/lib/collection/import";
import { readdRequest } from "@/lib/collection/readd";
import { addCards } from "@/lib/collection/service";
import { addWant, wantList } from "@/lib/collection/wants";
import { POST as addItems } from "@/app/api/collection/items/route";
import { POST as scanUndo } from "@/app/api/scan/undo/route";
import { seededDb } from "./helpers";

/*
 * The want list keeps itself: a card you added to it comes off when you get it, by any route (a
 * scan, a typed add, an import or an update from the same app), in the same write as the copies;
 * Undo of that add puts it back. Proxies don't count, and putting removed copies back doesn't either.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
const SOL_ORACLE = "6ad8011d-3471-4369-9d68-b264cc027487";

const g = globalThis as unknown as { __mtgDb?: Promise<Db> };
let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await seededDb());
  g.__mtgDb = Promise.resolve(db);
});
afterEach(() => {
  delete g.__mtgDb;
  cleanup();
});

const wanted = async (oracleId = SOL_ORACLE) => (await db.select().from(wants).where(eq(wants.oracleId, oracleId)))[0]?.quantity ?? 0;
const post = (handler: (r: Request) => Promise<Response>, url: string, body: unknown) =>
  handler(new Request(`http://localhost${url}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }));

describe("the want list keeps itself", () => {
  it("a scan takes the card off, says so, and its Undo puts it back", async () => {
    await addWant(db, SOL_ORACLE, 2, new Date("2026-12-01T00:00:00Z"));
    const res = await post(addItems, "/api/collection/items", { source: "scanner", cards: [{ scryfallId: SOL, quantity: 1, finish: "nonfoil" }] });
    const body = (await res.json()) as { added: { itemId: number }[]; wanted?: { oracleId: string; quantity: number }[] };
    expect(body.wanted).toEqual([{ oracleId: SOL_ORACLE, quantity: 1, addedAt: "2026-12-01T00:00:00.000Z" }]);
    expect(await wanted()).toBe(1);
    // Another copy: the want is met, and the row goes.
    await post(addItems, "/api/collection/items", { source: "scanner", cards: [{ scryfallId: SOL, quantity: 1, finish: "nonfoil" }] });
    expect(await wanted()).toBe(0);
    expect((await wantList(db)).find((w) => w.oracleId === SOL_ORACLE)).toBeUndefined();
    // Undo the last scan: one copy fewer, and the card is wanted again.
    const undo = await post(scanUndo, "/api/scan/undo", { itemId: body.added[0].itemId, quantity: 1, wanted: 1 });
    expect(undo.status).toBe(200);
    expect(await wanted()).toBe(1);
    expect((await db.select().from(collectionItems))[0].quantity).toBe(1);
  });

  it("a typed add of several copies takes only what's wanted", async () => {
    await addWant(db, SOL_ORACLE, 1);
    const r = await addCards(db, [{ identity: { name: "Sol Ring" }, quantity: 3, finish: "nonfoil" }], { source: "manual" });
    expect(r.wanted?.[0].quantity).toBe(1);
    expect(await wanted()).toBe(0);
  });

  it("a proxy isn't the card you wanted", async () => {
    await addWant(db, SOL_ORACLE, 1);
    const r = await addCards(db, [{ identity: { scryfallId: SOL }, quantity: 1, finish: "nonfoil", proxy: true }], { source: "manual" });
    expect(r.wanted).toBeUndefined();
    expect(await wanted()).toBe(1);
  });

  it("putting removed copies back leaves the want list alone", async () => {
    const [item] = (await addCards(db, [{ identity: { scryfallId: SOL }, quantity: 1, finish: "nonfoil" }], { source: "manual" })).added;
    const [row] = await db.select().from(collectionItems).where(eq(collectionItems.id, item.itemId));
    await db.delete(collectionItems);
    await addWant(db, SOL_ORACLE, 1);
    const res = await post(addItems, "/api/collection/items", readdRequest(row));
    expect(res.status).toBe(201);
    expect(await wanted()).toBe(1);
  });

  it("an import takes cards off, and undoing it puts them back", async () => {
    const [bolt] = await db.select({ oracleId: cards.oracleId }).from(cards).where(eq(cards.name, "Lightning Bolt"));
    await addWant(db, SOL_ORACLE, 1);
    await addWant(db, bolt.oracleId, 3);
    const res = await importCollection(db, { text: "1 Sol Ring\n2 Lightning Bolt\n1 Forest", online: false });
    expect(await wanted()).toBe(0);
    expect(await wanted(bolt.oracleId)).toBe(1);
    await undoImport(db, res.batchId);
    expect(await wanted()).toBe(1);
    expect(await wanted(bolt.oracleId)).toBe(3);
  });

  it("an update from the same app takes off what it brings in", async () => {
    await importCollection(db, { text: "Count,Name\n1,Sol Ring\n", filename: "a.csv", online: false });
    await addWant(db, SOL_ORACLE, 2);
    // The same file a week later, with two more Sol Rings: they're the ones you wanted.
    await importCollection(db, { text: "Count,Name\n3,Sol Ring\n", filename: "a.csv", mode: "update", online: false });
    expect(await wanted()).toBe(0);
  });
});
