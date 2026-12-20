import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { printings, wants } from "@/db/schema";
import { addPrinting } from "@/lib/collection/service";
import { cardsToWant, setCards } from "@/lib/collection/sets";
import { addWant } from "@/lib/collection/wants";
import { DELETE as unwant, POST as want } from "@/app/api/wants/route";
import { seededDb } from "./helpers";

/* A set's page: add the cards you don't own in any printing to the want list at once, with Undo. */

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
const call = (h: (r: Request) => Promise<Response>, method: string, body: unknown) =>
  h(new Request("http://localhost/api/wants", { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }));

describe("wanting a set's missing cards", () => {
  it("adds the cards you don't own, leaves ones already wanted, and Undo takes off only what it added", async () => {
    // The fixture's sets are small: put two more cards into one.
    const code = "soc";
    const others = (await db.select().from(printings)).filter((p) => p.setCode !== code).slice(0, 2);
    for (const [i, p] of others.entries()) await db.insert(printings).values({ ...p, id: `00000000-0000-4000-8000-00000000010${i}`, setCode: code, collectorNumber: `90${i}` });
    const inSet = (await db.select().from(printings)).filter((p) => p.setCode === code);
    // Own the first card of the set (in this printing), and another of its cards in some other printing.
    await addPrinting(db, { scryfallId: inSet[0].id }, { source: "manual" });
    const set = (await setCards(db, code))!;
    const list = cardsToWant(set.cards);
    expect(list.map((c) => c.oracleId)).not.toContain(inSet[0].oracleId);
    expect(list.length).toBe(new Set(set.cards.filter((c) => !c.ownedAny && !/^(Plains|Island|Swamp|Mountain|Forest|Wastes)$/.test(c.name)).map((c) => c.oracleId)).size);
    expect(list.length).toBeGreaterThanOrEqual(3);
    await addWant(db, list[0].oracleId, 3);
    const res = await call(want, "POST", { oracleIds: list.map((c) => c.oracleId) });
    const { added } = (await res.json()) as { added: string[] };
    expect(added.sort()).toEqual(list.slice(1).map((c) => c.oracleId).sort());
    expect((await db.select().from(wants)).find((w) => w.oracleId === list[0].oracleId)?.quantity).toBe(3);
    await call(unwant, "DELETE", { oracleIds: added });
    expect((await db.select().from(wants)).map((w) => w.oracleId)).toEqual([list[0].oracleId]);
  });
});
