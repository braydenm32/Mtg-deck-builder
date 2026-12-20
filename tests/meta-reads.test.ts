import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems, meta } from "@/db/schema";
import { lastBackup } from "@/lib/backup";
import { catalogCounts } from "@/lib/cards/name-cache";
import { cardDataState } from "@/lib/cards/refresh";
import { lastSync } from "@/lib/cards/sync";
import { todayStats } from "@/lib/collection/stats";
import { readMeta, readMetas } from "@/lib/meta";
import { priceState } from "@/lib/prices/daily";
import { getSettings } from "@/lib/settings";
import { tempDb } from "./helpers";

/*
 * Today reads about a dozen bookkeeping values from `meta` (card data, prices, settings, backup).
 * On the hosted database each read was its own round trip; asked for together they're one.
 */

let db: Db;
let cleanup: () => void;
let trips: string[] = [];
beforeEach(async () => {
  process.env.DB_TRACE = "1";
  ({ db, cleanup } = await tempDb());
  await db.insert(meta).values([
    { key: "bulk:default_cards:updated_at", value: "2026-12-01T00:00:00.000Z" },
    { key: "catalog:counts", value: JSON.stringify({ cards: 3, printings: 5 }) },
    { key: "settings", value: JSON.stringify({ hidePrices: true }) },
    { key: "backup:last", value: JSON.stringify({ at: "2026-12-02T00:00:00.000Z", how: "download" }) },
    { key: "prices:done", value: "2026-12-03T00:00:00.000Z" },
  ]);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("[db-trip]")) trips.push(args[0]);
  });
  trips = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DB_TRACE;
  cleanup();
});

describe("reading meta values", () => {
  it("answers each key, and undefined for one that isn't set", async () => {
    const [a, b, c] = await Promise.all([readMeta(db, "prices:done"), readMeta(db, "nope"), readMeta(db, "prices:done")]);
    expect([a, b, c]).toEqual(["2026-12-03T00:00:00.000Z", undefined, "2026-12-03T00:00:00.000Z"]);
    expect(trips).toHaveLength(1);
    expect(await readMetas(db, ["settings", "nope"])).toEqual(new Map([["settings", JSON.stringify({ hidePrices: true })]]));
  });

  it("sends Today's bookkeeping reads as one query", async () => {
    const [state, prices, settings, backup, catalog, synced] = await Promise.all([
      cardDataState(db),
      priceState(db),
      getSettings(db),
      lastBackup(db),
      catalogCounts(db),
      lastSync(db),
    ]);
    expect(trips).toHaveLength(1);
    expect(state.lastSync).toBe("2026-12-01T00:00:00.000Z");
    expect(prices.done).toBe("2026-12-03T00:00:00.000Z");
    expect(prices.partway).toBe(false);
    expect(settings.hidePrices).toBe(true);
    expect(backup).toEqual({ at: "2026-12-02T00:00:00.000Z", how: "download" });
    expect(catalog).toEqual({ cards: 3, printings: 5 });
    expect(synced).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reads a value written just before (awaited) and fails every read when the query fails", async () => {
    await db.insert(meta).values({ key: "x:test", value: "1" }).onConflictDoUpdate({ target: meta.key, set: { value: "2" } });
    expect(await readMeta(db, "x:test")).toBe("1");
    const broken = { select: () => ({ from: () => ({ where: () => Promise.reject(new Error("offline")) }) }) } as unknown as Db;
    await expect(Promise.all([readMeta(broken, "a"), readMeta(broken, "b")])).rejects.toThrow("offline");
  });
});

describe("Today's first question", () => {
  it("knows whether you own any copies from a single row", async () => {
    expect((await todayStats(db)).hasCopies).toBe(false);
    await db.insert(collectionItems).values({ printingId: "p", oracleId: "o", quantity: 1, source: "manual", addedAt: "2026-12-01T00:00:00.000Z" });
    const s = await todayStats(db);
    expect(s).toEqual({ cards: 3, hasCopies: true, lastSync: "2026-12-01T00:00:00.000Z" });
  });
});
