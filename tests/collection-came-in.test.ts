import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems } from "@/db/schema";
import { applyBulk } from "@/lib/collection/bulk";
import { importCollection, undoImport } from "@/lib/collection/import";
import { matchingStackIds, parseFilters, queryCollection } from "@/lib/collection/query";
import { addCards } from "@/lib/collection/service";
import { seededDb } from "./helpers";

/*
 * "What just came in": the Collection narrowed to one import (?batch=) or one scan session
 * (?scanned=<when it began>), so Select all and the bulk actions reach exactly those cards.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
});
afterAll(() => cleanup());

const names = async (params: Record<string, string>) => (await queryCollection(db, parseFilters(params))).cards.map((c) => c.name).sort();

describe("what just came in", () => {
  it("an import's cards, including stacks it added to", async () => {
    const first = await importCollection(db, { text: "1 Sol Ring\n1 Lightning Bolt", online: false });
    // The same source again: Sol Ring merges into the first import's stack, and is marked as this one's.
    const second = await importCollection(db, { text: "2 Sol Ring\n1 Viscera Seer", online: false });
    expect(await names({ batch: String(second.batchId) })).toEqual(["Sol Ring", "Viscera Seer"]);
    expect(await names({ batch: String(first.batchId) })).toEqual(["Lightning Bolt"]);
    // Undo the second: Sol Ring's stack is the first import's again.
    await undoImport(db, second.batchId);
    expect(await names({ batch: String(first.batchId) })).toEqual(["Lightning Bolt", "Sol Ring"]);
  });

  it("a scan session's cards, and the bulk actions reach only those", async () => {
    // Scanned yesterday (by its stamp), then a session today.
    const [old] = (await addCards(db, [{ identity: { name: "Lightning Bolt" }, quantity: 1, finish: "nonfoil" }], { source: "scanner" })).added;
    await db.run(sql`UPDATE collection_items SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ${old.itemId}`);
    await db.run(sql`UPDATE collection_events SET at = '2026-01-01T00:00:00.000Z'`);
    const start = new Date(Date.now() - 1000).toISOString();
    await addCards(db, [{ identity: { scryfallId: SOL }, quantity: 1, finish: "nonfoil" }], { source: "scanner" });
    await addCards(db, [{ identity: { name: "Viscera Seer" }, quantity: 1, finish: "nonfoil" }], { source: "scanner" });
    // Typed by hand meanwhile: not part of the session.
    await addCards(db, [{ identity: { name: "Lightning Bolt" }, quantity: 1, finish: "foil" }], { source: "manual" });
    expect(await names({ scanned: start })).toEqual(["Sol Ring", "Viscera Seer"]);

    const ids = await matchingStackIds(db, parseFilters({ scanned: start }));
    await applyBulk(db, ids, { kind: "update", patch: { location: "Box 3" } });
    const inBox = await db.select({ id: collectionItems.id }).from(collectionItems).where(eq(collectionItems.location, "Box 3"));
    expect(inBox.map((r) => r.id).sort()).toEqual([...ids].sort());
    // Still the session's cards after the move.
    expect(await names({ scanned: start })).toEqual(["Sol Ring", "Viscera Seer"]);
    // A scanner card from before, only moved during the session, didn't come in.
    await applyBulk(db, [old.itemId], { kind: "update", patch: { location: "Box 4" } });
    expect(await names({ scanned: start })).toEqual(["Sol Ring", "Viscera Seer"]);
  });

  it("ignores a filter that isn't a number or a time", () => {
    expect(parseFilters({ batch: "x", scanned: "yesterday-ish" })).toMatchObject({ batch: undefined, scanned: undefined });
    expect(parseFilters({ batch: "7", scanned: "2026-12-20T09:41:00+11:00" })).toMatchObject({ batch: 7, scanned: "2026-12-19T22:41:00.000Z" });
  });
});
