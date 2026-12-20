import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { collectionEvents, collectionItems, requestKeys } from "@/db/schema";
import { addCards } from "@/lib/collection/service";
import { POST as addItems } from "@/app/api/collection/items/route";
import { seededDb } from "./helpers";

/*
 * A scan or a typed add on the hosted database: the copies, the request key's claim and the
 * activity line go in one batch (one round trip, all or nothing), not a transaction of one trip each.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
const SOL_ORACLE = "6ad8011d-3471-4369-9d68-b264cc027487";

const g = globalThis as unknown as { __mtgDb?: Promise<Db> };
let db: Db;
let cleanup: () => void;
let trips: string[] = [];
beforeEach(async () => {
  process.env.DB_TRACE = "1";
  ({ db, cleanup } = await seededDb());
  g.__mtgDb = Promise.resolve(db);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("[db-trip]")) trips.push(args[0]);
  });
  trips = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DB_TRACE;
  delete g.__mtgDb;
  cleanup();
});

const scan = (key?: string) =>
  addItems(
    new Request("http://x/api/collection/items", {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify({ source: "scanner", cards: [{ scryfallId: SOL, quantity: 1, finish: "nonfoil" }] }),
    }),
  );

describe("adding copies", () => {
  it("saves a scan in one write: the copy, the request key and the activity line", async () => {
    const res = await scan("scan-1");
    expect(res.status).toBe(201);
    const writes = trips.filter((t) => /insert into "collection_items"/i.test(t));
    expect(writes).toHaveLength(1);
    // The same trip carries the key's claim and the activity line.
    expect(writes[0]).toMatch(/insert into "request_keys"/i);
    expect(writes[0]).toMatch(/insert into "collection_events"/i);
    expect(trips.some((t) => /^\[db-trip\] (begin|commit)/.test(t))).toBe(false);
    // Read the key, find the printing, the batch, then the answer kept for the key.
    expect(trips.length).toBeLessThanOrEqual(4);
    // Sent again with the same key: nothing more.
    expect((await scan("scan-1")).status).toBe(201);
    const [stack] = await db.select().from(collectionItems).where(eq(collectionItems.printingId, SOL));
    expect(stack.quantity).toBe(1);
    expect(await db.select().from(collectionEvents).where(eq(collectionEvents.oracleId, SOL_ORACLE))).toHaveLength(1);
    expect(await db.select().from(requestKeys)).toHaveLength(1);
  });

  it("merges the same printing named twice in one add, as before", async () => {
    const r = await addCards(
      db,
      [
        { identity: { scryfallId: SOL }, quantity: 1, finish: "nonfoil" },
        { identity: { scryfallId: SOL }, quantity: 2, finish: "nonfoil" },
      ],
      { source: "manual" },
    );
    expect(r.added.map((a) => a.quantity)).toEqual([1, 3]);
    expect(r.added[0].itemId).toBe(r.added[1].itemId);
    const events = await db.select().from(collectionEvents);
    expect(events.map((e) => e.quantity)).toEqual([1, 2]);
  });

  it("answers a server fault (the device tries again) and keeps no key when the write fails", async () => {
    const broken = vi.spyOn(db, "batch").mockImplementationOnce(() => Promise.reject(new Error("lost")));
    const res = await scan("scan-2");
    expect(res.status).toBe(500);
    expect(broken).toHaveBeenCalledTimes(1);
    expect(await db.select().from(collectionItems)).toHaveLength(0);
    expect(await db.select().from(requestKeys)).toHaveLength(0);
  });
});
