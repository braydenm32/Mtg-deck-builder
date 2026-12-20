import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems, importBatches } from "@/db/schema";
import { getBatch, importCollection, previewUndo, undoImport } from "@/lib/collection/import";
import { addPrinting, moveItem, sellItem, setItemTags, setQuantity } from "@/lib/collection/service";
import { seededDb } from "./helpers";

/*
 * Undo of an import reverses only what that import did (src/lib/collection/import.ts, planUndo):
 * changes made afterwards, to the same cards or others, stay; cards the import touched that were
 * changed since are left as they are and named.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
const BOLT = "435589bb-27c6-4a6d-9d63-394d5092b9d8";
const SEER = "f511830b-1c1f-4d30-aa5d-4314726d142e";
const ATRAXA = "d0d33d52-3d28-4635-b985-51e126289259";
const KORVOLD = "607c1793-8e5a-4ebf-87c6-7f9c99bbd29a";
const ELDER = "7a8b1c49-8594-426d-b585-41140235bb0e";

const HEAD = "Name,Edition,Collector Number,Count,Foil\n";
const BASE = `${HEAD}Sol Ring,c21,263,2,\nLightning Bolt,m10,146,1,foil\nViscera Seer,soc,229,1,\n"Atraxa, Praetors' Voice",2xm,190,1,\n`;

let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await seededDb());
  await importCollection(db, { text: BASE, online: false });
});
afterEach(() => cleanup());

const rows = () => db.select().from(collectionItems).orderBy(collectionItems.id);
const stack = async (printingId: string, source = "csv:generic") => (await rows()).find((r) => r.printingId === printingId && r.source === source);
/** Everything a person sees of a stack (not its ids or times). */
const view = async () =>
  (await rows()).map((r) => ({ id: r.id, printingId: r.printingId, quantity: r.quantity, location: r.location, tags: r.tags, purchasePrice: r.purchasePrice, source: r.source }));

describe("undoing an Add on top import", () => {
  const ADD = `${HEAD}Sol Ring,c21,263,1,\n"Korvold, Fae-Cursed King",eoc,120,1,\nSakura-Tribe Elder,soc,285,2,\n`;

  it("takes out only what it added, and leaves later changes to other cards alone", async () => {
    const before = await view();
    const s = await importCollection(db, { text: ADD, mode: "add", online: false });
    expect((await stack(SOL))!.quantity).toBe(3);
    // It keeps what it changed, not a copy of every card from the app.
    const [b] = await db.select({ snapshot: importBatches.snapshot, changes: importBatches.changes }).from(importBatches).where(eq(importBatches.id, s.batchId));
    expect(b.snapshot).toBeNull();
    expect(b.changes).toMatchObject({ made: expect.any(Array), changed: [expect.objectContaining({ quantity: 2 })], removed: [] });

    // Afterwards, cards the import didn't touch are moved, tagged and counted.
    await moveItem(db, (await stack(ATRAXA))!.id, "Binder 1");
    await setItemTags(db, (await stack(SEER))!.id, ["cube"]);
    await setQuantity(db, (await stack(BOLT))!.id, 3);
    // And a card scanned since, of a printing the import added to, is a separate stack.
    await addPrinting(db, { scryfallId: SOL }, { source: "scanner" });
    const later = await view();

    expect(await previewUndo(db, s.batchId)).toEqual({ kind: "changes", undo: 3, kept: 0, names: [] });
    expect(await undoImport(db, s.batchId)).toEqual({ undone: 3, kept: 0, names: [] });

    const after = await view();
    // Sol Ring is back to 2; Korvold and the Elders are gone; the move, the tag, the count and the scan stay.
    expect(after).toEqual(later.filter((r) => r.printingId !== KORVOLD && r.printingId !== ELDER).map((r) => (r.printingId === SOL && r.source === "csv:generic" ? { ...r, quantity: 2 } : r)));
    expect(after.find((r) => r.printingId === ATRAXA)!.location).toBe("Binder 1");
    expect(after.find((r) => r.printingId === SEER)!.tags).toEqual(["cube"]);
    expect(after.find((r) => r.printingId === BOLT)!.quantity).toBe(3);
    expect(after.filter((r) => r.source === "csv:generic").map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect((await getBatch(db, s.batchId))!.result?.undo).toEqual({ undone: 3, kept: 0, names: [] });
  });

  it("leaves cards it touched that you changed since as they are, and says which", async () => {
    const s = await importCollection(db, { text: ADD, mode: "add", online: false });
    // Korvold (which it added) is moved to a binder; Sol Ring (which it added to) is counted again.
    await moveItem(db, (await stack(KORVOLD))!.id, "Binder 1");
    await setQuantity(db, (await stack(SOL))!.id, 5);

    expect(await previewUndo(db, s.batchId)).toEqual({ kind: "changes", undo: 1, kept: 2, names: ["Korvold, Fae-Cursed King", "Sol Ring"] });
    expect(await undoImport(db, s.batchId)).toMatchObject({ undone: 1, kept: 2 });
    expect(await stack(ELDER)).toBeUndefined();
    expect(await stack(KORVOLD)).toMatchObject({ quantity: 1, location: "Binder 1" });
    expect((await stack(SOL))!.quantity).toBe(5);
  });

  it("does nothing more for a card it added that you've since sold", async () => {
    const s = await importCollection(db, { text: ADD, mode: "add", online: false });
    await sellItem(db, (await stack(KORVOLD))!.id, 1, 12);
    expect(await undoImport(db, s.batchId)).toMatchObject({ undone: 2, kept: 0 });
    expect(await stack(KORVOLD)).toBeUndefined();
    expect((await stack(SOL))!.quantity).toBe(2);
  });
});

describe("undoing an Update what you have import", () => {
  // Sol Ring 2 → 3, Bolt and Atraxa the same, Viscera Seer gone, Korvold new.
  const UPDATE = `${HEAD}Sol Ring,c21,263,3,\nLightning Bolt,m10,146,1,foil\n"Atraxa, Praetors' Voice",2xm,190,1,\n"Korvold, Fae-Cursed King",eoc,120,1,\n`;

  it("puts back what it changed and removed, takes out what it added, and nothing else", async () => {
    const seer = (await stack(SEER))!;
    await setItemTags(db, seer.id, ["cube"]);
    const s = await importCollection(db, { text: UPDATE, mode: "update", online: false });
    expect(await stack(SEER)).toBeUndefined();
    // Afterwards, a card it left alone is tagged and another moved.
    await setItemTags(db, (await stack(BOLT))!.id, ["deck box"]);
    await moveItem(db, (await stack(ATRAXA))!.id, "Binder 1");

    expect(await previewUndo(db, s.batchId)).toMatchObject({ kind: "changes", undo: 3, kept: 0 });
    await undoImport(db, s.batchId);
    expect((await stack(SOL))!.quantity).toBe(2);
    expect(await stack(KORVOLD)).toBeUndefined();
    // The removed stack is back as it was, with its id (so deck links to it still work) and tags.
    expect(await stack(SEER)).toMatchObject({ id: seer.id, quantity: 1, tags: ["cube"] });
    expect((await stack(BOLT))!.tags).toEqual(["deck box"]);
    expect((await stack(ATRAXA))!.location).toBe("Binder 1");
  });

  it("leaves a card it changed that you've since sold some of, or tagged, as it is", async () => {
    const s = await importCollection(db, { text: UPDATE, mode: "update", online: false });
    await sellItem(db, (await stack(SOL))!.id, 1, 1.5);
    await setItemTags(db, (await stack(KORVOLD))!.id, ["new"]);

    expect(await previewUndo(db, s.batchId)).toEqual({ kind: "changes", undo: 1, kept: 2, names: ["Korvold, Fae-Cursed King", "Sol Ring"] });
    await undoImport(db, s.batchId);
    expect((await stack(SOL))!.quantity).toBe(2); // 3 from the file, one sold: not put back to the 2 before
    expect((await stack(KORVOLD))!.tags).toEqual(["new"]);
    expect(await stack(SEER)).toMatchObject({ quantity: 1 });
  });

  it("leaves a card it changed that you've since removed", async () => {
    const s = await importCollection(db, { text: UPDATE, mode: "update", online: false });
    await setQuantity(db, (await stack(SOL))!.id, 0);
    expect(await undoImport(db, s.batchId)).toMatchObject({ undone: 2, kept: 1, names: ["Sol Ring"] });
    expect(await stack(SOL)).toBeUndefined();
  });
});

describe("imports from before Undo kept their changes", () => {
  it("can still be undone from the snapshot, and first counts the cards changed since", async () => {
    const before = await rows();
    const s = await importCollection(db, { text: `${HEAD}Sol Ring,c21,263,3,\n`, mode: "add", online: false });
    // Make it look like an import from before: a snapshot of the app's cards and no change record,
    // and stacks last changed when they were added (as the backfill leaves them).
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    await db.update(collectionItems).set({ addedAt: ago(120), updatedAt: ago(120) });
    await db
      .update(importBatches)
      .set({ snapshot: before as unknown as Record<string, unknown>[], changes: null, createdAt: ago(60) })
      .where(eq(importBatches.id, s.batchId));
    expect(await previewUndo(db, s.batchId)).toEqual({ kind: "snapshot", since: 0 });

    // Since then: a move (in the activity log) and a tag (only in the stack's updatedAt).
    await moveItem(db, (await stack(ATRAXA))!.id, "Binder 1");
    await setItemTags(db, (await stack(SEER))!.id, ["cube"]);
    expect(await previewUndo(db, s.batchId)).toEqual({ kind: "snapshot", since: 2 });

    expect(await undoImport(db, s.batchId)).toBeTruthy();
    expect((await stack(SOL))!.quantity).toBe(2);
    // The old way puts everything back, which is what the warning was about.
    expect((await stack(ATRAXA))!.location).toBe("");
    expect(await previewUndo(db, s.batchId)).toBeUndefined();
  });
});
