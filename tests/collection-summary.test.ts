import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, meta, printings } from "@/db/schema";
import { makeBackup, restoreBackup } from "@/lib/backup";
import { applyBulk, undoBulk } from "@/lib/collection/bulk";
import { importCollection, undoImport } from "@/lib/collection/import";
import { changeCopies } from "@/lib/collection/correct";
import { giveAllAHome } from "@/lib/collection/locations";
import { collectionTotals } from "@/lib/collection/query";
import { addCards, moveItem, removeItem, sellItem, setItemTags, setPurchasePrice, setQuantity } from "@/lib/collection/service";
import { narrows, wholeCollectionTotals } from "@/lib/collection/summary";
import { completeTrade, undoTrade } from "@/lib/collection/trade-apply";
import { pagesVersion } from "@/lib/versions";
import { seededDb } from "./helpers";

/*
 * The whole collection's totals are kept in `meta` under the collection's version, which the
 * database's triggers move on every write to a stack, a card's name or price, or a printing's
 * price. The kept totals must always equal a fresh count, whatever wrote what: a random series of
 * writes through every path, checked after each one.
 */

let db: Db;
let cleanup: () => void;
let ids: string[] = [];
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  ids = (await db.select({ id: printings.id }).from(printings)).map((p) => p.id);
});
afterAll(() => cleanup());

/** A small seeded random, so a failure can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("the kept collection summary", () => {
  it("equals a fresh count after every kind of write, in a random order", async () => {
    const r = rng(20261220);
    const pick = <T,>(list: readonly T[]) => list[Math.floor(r() * list.length)];
    const stacks = async () => (await db.select({ id: collectionItems.id, quantity: collectionItems.quantity }).from(collectionItems)).map((s) => s);
    const writes: [string, () => Promise<unknown>][] = [
      ["add copies", () => addCards(db, [{ identity: { scryfallId: pick(ids) }, quantity: 1 + Math.floor(r() * 3), finish: pick(["nonfoil", "foil", "etched"] as const), proxy: r() < 0.2 }], { source: "manual" })],
      ["scan", () => addCards(db, [{ identity: { scryfallId: pick(ids) }, quantity: 1, finish: "nonfoil", printingConfidence: r() < 0.3 ? "guessed" : "exact" }], { source: "scanner" })],
      ["set a count", async () => { const s = pick(await stacks()); if (s) await setQuantity(db, s.id, 1 + Math.floor(r() * 4)); }],
      ["sell", async () => { const s = pick(await stacks()); if (s) await sellItem(db, s.id, 1, 2.5); }],
      ["move", async () => { const s = pick(await stacks()); if (s) await moveItem(db, s.id, pick(["Binder 1", "Box A", ""]), 1); }],
      ["remove", async () => { const s = pick(await stacks()); if (s) await removeItem(db, s.id); }],
      ["tags", async () => { const s = pick(await stacks()); if (s) await setItemTags(db, s.id, ["trade"]); }],
      ["paid", async () => { const s = pick(await stacks()); if (s) await setPurchasePrice(db, s.id, 3); }],
      ["correct copies", async () => { const s = pick(await stacks()); if (s) await changeCopies(db, s.id, pick([{ finish: "foil" as const }, { proxy: r() < 0.5 }, { printingId: pick(ids) }, { condition: "LP", lang: "ja" }]), 1 + Math.floor(r() * 2)).catch(() => undefined); }],
      ["make a trade", async () => {
        const s = pick(await stacks());
        const [card] = await db.select({ oracleId: cards.oracleId }).from(cards).limit(1).offset(Math.floor(r() * 20));
        await completeTrade(db, { give: s ? [{ itemId: s.id, quantity: 1 }] : [], get: card ? [{ oracleId: card.oracleId, quantity: 1 + Math.floor(r() * 2) }] : [], location: pick(["Box T", ""]) }).catch(() => undefined);
      }],
      ["undo a trade", () => undoTrade(db)],
      ["bulk proxy", async () => { const s = await stacks(); await applyBulk(db, s.slice(0, 3).map((x) => x.id), { kind: "update", patch: { proxy: r() < 0.5 } }); }],
      ["bulk move", async () => { const s = await stacks(); await applyBulk(db, s.slice(-3).map((x) => x.id), { kind: "update", patch: { location: "Box B" } }); }],
      ["undo bulk", () => undoBulk(db)],
      ["give all a home", () => giveAllAHome(db, "Box C")],
      ["import", () => importCollection(db, { text: "2 Sol Ring\n1 Lightning Bolt\n1 Forest", online: false })],
      ["undo an import", async () => {
        const res = await importCollection(db, { text: "1 Sol Ring\n3 Lightning Bolt", online: false });
        if (res.batchId) await undoImport(db, res.batchId);
      }],
      ["a printing's price changes (the daily price check)", async () => { await db.update(printings).set({ priceUsd: Math.round(r() * 2000) / 100 }).where(eq(printings.id, pick(ids))); }],
      ["a foil price appears", async () => { await db.update(printings).set({ priceUsdFoil: Math.round(r() * 5000) / 100 }).where(eq(printings.id, pick(ids))); }],
      ["a card's price changes", async () => { const [c] = await db.select({ id: cards.oracleId }).from(cards).limit(1).offset(Math.floor(r() * 20)); if (c) await db.update(cards).set({ priceUsd: Math.round(r() * 900) / 100 }).where(eq(cards.oracleId, c.id)); }],
      ["raw SQL on a stack", async () => { await db.run(sql`UPDATE collection_items SET quantity = quantity + 1, updated_at = ${new Date().toISOString()} WHERE id = (SELECT max(id) FROM collection_items)`); }],
    ];
    const done: string[] = [];
    for (let i = 0; i < 120; i++) {
      const [name, write] = pick(writes);
      await write();
      done.push(name);
      const fresh = await collectionTotals(db);
      expect(await wholeCollectionTotals(db), `after ${done.join(", ")}`).toEqual(fresh);
      // Asked again with nothing changed: the kept one, still right.
      expect(await wholeCollectionTotals(db)).toEqual(fresh);
    }
    // Everything was tried.
    expect(new Set(done).size).toBe(writes.length);
    expect((await collectionTotals(db)).copies).toBeGreaterThan(0);
  });

  it("follows a card renamed to a basic land (unique cards leave basics out)", async () => {
    await wholeCollectionTotals(db);
    const [owned] = await db.select({ oracleId: collectionItems.oracleId }).from(collectionItems).limit(1);
    const [card] = await db.select({ name: cards.name }).from(cards).where(eq(cards.oracleId, owned.oracleId));
    await db.update(cards).set({ name: "Plains" }).where(eq(cards.oracleId, owned.oracleId));
    expect(await wholeCollectionTotals(db)).toEqual(await collectionTotals(db));
    await db.update(cards).set({ name: card.name }).where(eq(cards.oracleId, owned.oracleId));
    expect(await wholeCollectionTotals(db)).toEqual(await collectionTotals(db));
  });

  it("follows a restore from a backup", async () => {
    const backup = await makeBackup(db);
    await wholeCollectionTotals(db);
    await db.delete(collectionItems);
    expect((await wholeCollectionTotals(db)).copies).toBe(0);
    await restoreBackup(db, backup, { online: false });
    const fresh = await collectionTotals(db);
    expect(fresh.copies).toBeGreaterThan(0);
    expect(await wholeCollectionTotals(db)).toEqual(fresh);
  });

  it("isn't used once it could be out of date, even if its row was written late", async () => {
    const before = await wholeCollectionTotals(db);
    const [kept] = await db.select().from(meta).where(eq(meta.key, "collection:summary"));
    await addCards(db, [{ identity: { scryfallId: ids[0] }, quantity: 5, finish: "nonfoil" }], { source: "manual" });
    // A summary worked out before the write lands after it (a slow request): it names the old version.
    await db.update(meta).set({ value: kept.value }).where(eq(meta.key, "collection:summary"));
    const now = await wholeCollectionTotals(db);
    expect(now.copies).toBe(before.copies + 5);
    expect(now).toEqual(await collectionTotals(db));
  });

  it("is only for the whole collection", () => {
    expect(narrows({})).toBe(false);
    expect(narrows({ sort: "price", page: 3, group: "set", view: "grid" })).toBe(false);
    for (const f of [{ q: "sol" }, { ci: "B" }, { type: "land" }, { rarity: "rare" }, { set: "c21" }, { commander: true }, { loc: "Box A" }, { nohome: true }, { batch: 3 }, { scanned: "2026-12-20T01:00:00.000Z" }]) expect(narrows(f)).toBe(true);
  });
});

describe("the version of the pages kept on a device", () => {
  it("changes with your copies, your decks, the settings and the date, and only then", async () => {
    const day = new Date("2026-12-20T03:00:00Z");
    const v = await pagesVersion(db, day);
    expect(await pagesVersion(db, day)).toBe(v);
    // Reading doesn't change it; a price check that changes nothing doesn't either.
    await collectionTotals(db);
    const [p] = await db.select().from(printings).limit(1);
    await db.update(printings).set({ priceUsd: p.priceUsd }).where(eq(printings.id, p.id));
    expect(await pagesVersion(db, day)).toBe(v);

    await addCards(db, [{ identity: { scryfallId: ids[1] }, quantity: 1, finish: "nonfoil" }], { source: "manual" });
    const afterCopy = await pagesVersion(db, day);
    expect(afterCopy).not.toBe(v);

    await db.run(sql`INSERT INTO decks (name, commander_oracle_id, color_identity, status, settings, created_at, updated_at) VALUES ('T', 'x', '', 'idea', '{}', 'a', 'a')`);
    const afterDeck = await pagesVersion(db, day);
    expect(afterDeck).not.toBe(afterCopy);

    await db.insert(meta).values({ key: "settings", value: JSON.stringify({ hidePrices: true }) }).onConflictDoUpdate({ target: meta.key, set: { value: JSON.stringify({ hidePrices: true }) } });
    const afterSettings = await pagesVersion(db, day);
    expect(afterSettings).not.toBe(afterDeck);
    expect(await pagesVersion(db, new Date("2026-12-21T03:00:00Z"))).not.toBe(afterSettings);
  });
});
