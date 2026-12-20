import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems } from "@/db/schema";
import { getBatch, importCollection, nextOpenMiss, previewImport, resolveMiss, undoImport, withPlace } from "@/lib/collection/import";
import { importRequestSchema } from "@/lib/collection/import-schema";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";
import { addPrinting } from "@/lib/collection/service";
import type { CardEntry } from "@/lib/cards/identity";
import { seededDb } from "./helpers";

/*
 * "Put these in" on Import a file: a box or binder for the rows whose file gives no place
 * (src/lib/collection/import.ts, withPlace). It's kept with the import, and Undo still reverses
 * exactly what the import did.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
const SEER = "f511830b-1c1f-4d30-aa5d-4314726d142e";
const ELDER = "7a8b1c49-8594-426d-b585-41140235bb0e";

// Sol Ring has no place; the Seer is in "Trade binder"; the Elders have none.
const FILE = "Name,Edition,Collector Number,Count,Location\nSol Ring,c21,263,2,\nViscera Seer,soc,229,1,Trade binder\nSakura-Tribe Elder,soc,285,3,\n";

let db: Db;
let cleanup: () => void;
beforeEach(async () => ({ db, cleanup } = await seededDb()));
afterEach(() => cleanup());

const rows = () => db.select().from(collectionItems).orderBy(collectionItems.id);
const where = async () => Object.fromEntries((await rows()).map((r) => [`${r.printingId}|${r.source}`, { quantity: r.quantity, location: r.location }]));

describe("withPlace", () => {
  const entry = (quantity: number, location?: string) => ({ entry: { quantity, location } as CardEntry });

  it("gives the place only to rows without one", () => {
    const { rows: out, placed } = withPlace([entry(2), entry(1, "Binder 1"), entry(3, "  ")], "  Box 3 ");
    expect(out.map((r) => r.entry.location)).toEqual(["Box 3", "Binder 1", "Box 3"]);
    expect(placed).toBe(5);
  });

  it("changes nothing without a place", () => {
    const given = [entry(2)];
    expect(withPlace(given, undefined)).toEqual({ rows: given, placed: 0 });
    expect(withPlace(given, "   ")).toEqual({ rows: given, placed: 0 });
  });

  it("keeps to the longest place name", () => {
    expect(withPlace([entry(1)], "x".repeat(500)).rows[0].entry.location).toHaveLength(PLACE_MAX_LENGTH);
  });
});

describe("the import request", () => {
  it("accepts a place up to the place limit and trims it", () => {
    expect(importRequestSchema.safeParse({ text: "x", place: " Box 3 " }).data?.place).toBe("Box 3");
    expect(importRequestSchema.safeParse({ text: "x", place: "x".repeat(PLACE_MAX_LENGTH) }).success).toBe(true);
    expect(importRequestSchema.safeParse({ text: "x", place: "x".repeat(PLACE_MAX_LENGTH + 1) }).success).toBe(false);
  });
});

describe("importing with Put these in", () => {
  it("counts the copies the file gives no place, for the form", async () => {
    expect((await previewImport(db, { text: FILE })).placeless).toBe(5);
  });

  it("puts rows without a place there, keeps the file's places, and says so on the import", async () => {
    const s = await importCollection(db, { text: FILE, place: "Box 3", online: false });
    expect(await where()).toEqual({
      [`${SOL}|csv:generic`]: { quantity: 2, location: "Box 3" },
      [`${SEER}|csv:generic`]: { quantity: 1, location: "Trade binder" },
      [`${ELDER}|csv:generic`]: { quantity: 3, location: "Box 3" },
    });
    expect((await getBatch(db, s.batchId))!.result?.place).toEqual({ name: "Box 3", copies: 5 });
  });

  it("counts only matched copies as put there", async () => {
    const s = await importCollection(db, { text: `${FILE}Not A Real Card,xyz,1,4,\n`, place: "Box 3", online: false });
    expect(s.unmatched).toBe(1);
    expect((await getBatch(db, s.batchId))!.result?.place).toEqual({ name: "Box 3", copies: 5 });
  });

  it("records no place when nothing went there", async () => {
    await importCollection(db, { text: FILE, online: false });
    // The same file again as an update: nothing is new, so nothing goes in the box.
    const s = await importCollection(db, { text: FILE, mode: "update", place: "Box 3", online: false });
    expect((await getBatch(db, s.batchId))!.result?.place).toBeUndefined();
    expect((await rows()).filter((r) => r.location === "Box 3")).toEqual([]);
  });

  it("records no place when none was given", async () => {
    const s = await importCollection(db, { text: FILE, online: false });
    expect((await getBatch(db, s.batchId))!.result?.place).toBeUndefined();
    expect((await rows()).find((r) => r.printingId === SOL)!.location).toBe("");
  });

  it("is undone exactly, including copies added to a stack already in that box", async () => {
    // Two Sol Rings are already in Box 3 (scanned), from another source.
    await addPrinting(db, { scryfallId: SOL, quantity: 2, location: "Box 3" }, { source: "scanner" });
    // And one from an earlier import of this app, in Box 3 too.
    await importCollection(db, { text: "Name,Edition,Collector Number,Count\nSol Ring,c21,263,1\n", place: "Box 3", online: false });
    const before = await where();

    const s = await importCollection(db, { text: FILE, place: "Box 3", online: false });
    // The import added to the app's Box 3 Sol Rings and left the scanned ones alone.
    expect((await where())[`${SOL}|csv:generic`]).toEqual({ quantity: 3, location: "Box 3" });
    expect((await where())[`${SOL}|scanner`]).toEqual({ quantity: 2, location: "Box 3" });

    expect(await undoImport(db, s.batchId)).toMatchObject({ undone: 3, kept: 0 });
    expect(await where()).toEqual(before);
  });

  it("on an update, puts only new cards there; cards you have keep their place", async () => {
    await importCollection(db, { text: "Name,Edition,Collector Number,Count\nSol Ring,c21,263,1\n", online: false });
    const s = await importCollection(db, { text: FILE, mode: "update", place: "Box 3", online: false });
    expect(await where()).toEqual({
      // Sol Ring was already here with no place: it stays so, with the file's count.
      [`${SOL}|csv:generic`]: { quantity: 2, location: "" },
      [`${SEER}|csv:generic`]: { quantity: 1, location: "Trade binder" },
      [`${ELDER}|csv:generic`]: { quantity: 3, location: "Box 3" },
    });
    // Only the Elders were new, so only their copies count as put there.
    expect((await getBatch(db, s.batchId))!.result?.place).toEqual({ name: "Box 3", copies: 3 });
    await undoImport(db, s.batchId);
    expect(await where()).toEqual({ [`${SOL}|csv:generic`]: { quantity: 1, location: "" } });
  });
});

describe("the next row to fix", () => {
  it("offers the import's next open row after the one just fixed, going round to the first", async () => {
    const text = "Name,Edition,Collector Number,Count\nNope One,xyz,1,1\nSol Ring,c21,263,1\nNope Two,xyz,2,2\nNope Three,xyz,3,1\n";
    const s = await importCollection(db, { text, online: false });
    const misses = (await getBatch(db, s.batchId))!.misses;
    expect(misses.map((m) => m.name)).toEqual(["Nope One", "Nope Two", "Nope Three"]);
    const [one, two, three] = misses;

    await resolveMiss(db, s.batchId, two.id, "added");
    expect(await nextOpenMiss(db, s.batchId, two.rowNumber)).toEqual({
      next: { id: three.id, rowNumber: three.rowNumber, name: "Nope Three", setCode: "xyz", collectorNumber: "3", quantity: 1 },
      left: 2,
    });
    await resolveMiss(db, s.batchId, three.id, "added");
    expect(await nextOpenMiss(db, s.batchId, three.rowNumber)).toMatchObject({ next: { id: one.id }, left: 1 });
    await resolveMiss(db, s.batchId, one.id, "not-owned");
    expect(await nextOpenMiss(db, s.batchId, one.rowNumber)).toEqual({ next: null, left: 0 });
  });
});
