import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@libsql/client";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";
import { collectionItems, deckCards, decks } from "@/db/schema";
import { addCards, addPrinting } from "@/lib/collection/service";
import { cardHint, deviceCards } from "@/lib/palette";
import { quickSearch } from "@/lib/search";
import { seededDb } from "./helpers";

let db: Db;
let cleanup: () => void;
const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";

beforeEach(async () => {
  ({ db, cleanup } = await seededDb());
  await addPrinting(db, { scryfallId: SOL, quantity: 2, condition: "NM", location: "Box 4" }, { source: "manual" });
  await addPrinting(db, { scryfallId: SOL, quantity: 1, condition: "NM", location: "Binder A" }, { source: "manual" });
  await addCards(db, [{ identity: { name: "Lightning Bolt" }, quantity: 1, finish: "nonfoil", location: "" }], { source: "manual" }, { online: false });
});
afterEach(() => cleanup());

/** Every SQL statement sent, through a client wrapped the way scripts/bench-remote.mts counts trips. */
function counted(): { db: Db; statements: string[] } {
  const statements: string[] = [];
  const client = new Proxy(db.$client, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv);
      if (typeof v !== "function") return v;
      if (prop === "execute") return (s: { sql: string } | string, a?: unknown) => (statements.push(typeof s === "string" ? s : s.sql), v.call(t, s, a));
      return v.bind(t);
    },
  }) as Client;
  return { db: drizzle(client, { schema }) as unknown as Db, statements };
}

describe("⌘K card answers", () => {
  it("says how many you own, how many are free and where they are", async () => {
    const [box] = await db.select().from(collectionItems).where(eq(collectionItems.location, "Box 4"));
    const [deck] = await db.insert(decks).values({ name: "Ring deck", commanderOracleId: box.oracleId, status: "building", createdAt: "t", updatedAt: "t" }).returning();
    await db.insert(deckCards).values({ deckId: deck.id, oracleId: box.oracleId, collectionItemId: box.id });

    const sol = (await quickSearch(db, "sol r")).cards;
    expect(sol).toEqual([expect.objectContaining({ name: "Sol Ring", copies: 3, proxies: 0, free: 2, places: ["Box 4", "Binder A"] })]);
    expect(cardHint(sol[0])).toBe("3 owned · 2 free · Box 4, Binder A");

    const bolt = (await quickSearch(db, "bolt")).cards;
    expect(cardHint(bolt[0])).toBe("1 owned · 1 free · needs a home");
    // Not owned: not listed.
    expect((await quickSearch(db, "atraxa")).cards).toEqual([]);
  });

  it("finds a deck by its commander", async () => {
    const [box] = await db.select().from(collectionItems).where(eq(collectionItems.location, "Box 4"));
    await db.insert(decks).values({ name: "Artifacts", commanderOracleId: box.oracleId, status: "idea", createdAt: "t", updatedAt: "t" });
    expect((await quickSearch(db, "sol ring")).decks).toEqual([{ id: expect.any(Number), name: "Artifacts", commander: "Sol Ring", status: "Idea" }]);
  });

  it("never scans the whole card list or collection: it asks only about the matching names", async () => {
    const { db: watched, statements } = counted();
    await quickSearch(watched, "sol r"); // loads the server's name list once
    statements.length = 0;
    await quickSearch(watched, "sol r");
    expect(statements.length).toBe(2); // the decks, and the owned matches
    for (const s of statements) {
      const plan = await db.$client.execute({ sql: `EXPLAIN QUERY PLAN ${s}`, args: Array((s.match(/\?/g) ?? []).length).fill(null) });
      const scans = plan.rows.map((r) => String(r.detail)).filter((d) => /^SCAN (c|ci|cards|collection_items)\b/.test(d));
      expect(scans).toEqual([]);
    }
  });
});

describe("the hint", () => {
  it("names at most two places, then how many more", () => {
    // Boxes come before "needs a home", whatever holds the most copies: the end of the line is cut off on a phone.
    expect(cardHint({ copies: 5, proxies: 1, free: 0, places: ["Box 1", "", "Box 2", "Box 3"] })).toBe("5 owned · 1 proxy · 0 free · Box 1, Box 2, +2 more");
    expect(cardHint({ copies: 3, proxies: 0, free: 1, places: ["", "Box 3"] })).toBe("3 owned · 1 free · Box 3, needs a home");
  });
  it("leaves the places out when they aren't known (offline)", () => {
    expect(cardHint({ copies: 2, proxies: 2, free: 1, places: null })).toBe("2 owned · 2 proxies · 1 free");
  });
});

describe("the device's answer, offline", () => {
  const list = [
    { oracleId: "a", name: "Sol Ring", normName: "sol ring", typeLine: "Artifact" },
    { oracleId: "b", name: "Solemn Simulacrum", normName: "solemn simulacrum", typeLine: "Artifact Creature" },
    { oracleId: "c", name: "Consecrated Sphinx", normName: "consecrated sphinx", typeLine: "Creature" },
  ];
  it("lists only owned cards, with free copies worked out from the decks holding them", () => {
    const owned = new Map([
      ["a", ["a", 3, 2, 1, [[7, 1]]] as const],
      ["c", ["c", 1, 1, 0, []] as const],
    ]) as unknown as Parameters<typeof deviceCards>[1];
    expect(deviceCards(list, owned, "so")).toEqual([{ oracleId: "a", name: "Sol Ring", typeLine: "Artifact", copies: 3, proxies: 1, free: 2, places: null }]);
    expect(deviceCards(list, owned, "s").map((c) => c.name)).toEqual(["Sol Ring", "Consecrated Sphinx"]);
  });
});
