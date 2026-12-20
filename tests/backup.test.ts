import { getTableName, is, sql } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";
import {
  cards,
  collectionEvents,
  collectionItems,
  deckCards,
  deckSnapshots,
  decks,
  games,
  importBatches,
  packageCards,
  packages,
  priceAlerts,
  printings,
  unmatchedRows,
  valueHistory,
  vibes,
  wants,
} from "@/db/schema";
import { BACKUP_DUE_DAYS, BACKUP_TABLES, backupDue, lastBackup, makeBackup, noteBackup, NOT_IN_BACKUP, parseBackup, restoreBackup, type Backup } from "@/lib/backup";
import { listVersions, recordVersion } from "@/lib/deck/history";
import { uploadedText } from "@/lib/http";
import { seededDb } from "./helpers";

const tables = Object.values(schema).filter((v) => is(v, SQLiteTable)) as SQLiteTable[];

describe("what a backup holds", () => {
  it("covers every table: each is in the backup or named as safe to leave out, with a reason", () => {
    const names = tables.map((t) => getTableName(t));
    const inBackup = new Set<string>(BACKUP_TABLES);
    const missing = names.filter((n) => !inBackup.has(n) && !(n in NOT_IN_BACKUP));
    // A new table goes in BACKUP_TABLES (and makeBackup/restoreBackup) if it holds anything of yours,
    // otherwise in NOT_IN_BACKUP with one line on why it can be rebuilt (src/lib/backup.ts).
    expect(missing).toEqual([]);
    expect(names.filter((n) => inBackup.has(n) && n in NOT_IN_BACKUP)).toEqual([]);
    for (const n of [...inBackup, ...Object.keys(NOT_IN_BACKUP)]) expect(names, `${n} isn't a table`).toContain(n);
    for (const reason of Object.values(NOT_IN_BACKUP)) expect(reason.length).toBeGreaterThan(10);
  });
});

/** Every row of a table, in a stable order, the import's undo snapshot left out (never backed up). */
async function dump(db: Db, table: string) {
  const r = await db.$client.execute(`SELECT * FROM "${table}" ORDER BY 1, 2`);
  return r.rows.map((row) => {
    const o = { ...row } as Record<string, unknown>;
    if (table === "import_batches") delete o.snapshot;
    return o;
  });
}

/** Something of yours in every table a backup holds. */
async function fillEverything(db: Db) {
  const [p, q] = await db.select().from(printings).limit(2);
  const at = "2026-11-01T10:00:00.000Z";
  const [batch] = await db.insert(importBatches).values({ source: "csv:mythic-tools", filename: "cards.csv", createdAt: at, rowCount: 3, matchedCount: 2, unmatchedCount: 1, snapshot: [{ id: 1 }] }).returning();
  await db.insert(unmatchedRows).values({ batchId: batch.id, rowNumber: 3, name: "Nope", reason: "not found", raw: { Name: "Nope" } });
  const [item] = await db
    .insert(collectionItems)
    .values([
      { printingId: p.id, oracleId: p.oracleId, quantity: 2, location: "Binder 1", source: "manual", addedAt: at, tags: ["trade"] },
      { printingId: q.id, oracleId: q.oracleId, quantity: 1, finish: "foil", source: "csv:mythic-tools", batchId: batch.id, addedAt: at, purchasePrice: 1.5 },
    ])
    .returning();
  const [deck] = await db
    .insert(decks)
    .values({ name: "Night deck", commanderOracleId: p.oracleId, status: "building", settings: { aesthetic: { vibe: { id: 1, name: "Moonlit" } } }, folder: "Pod", createdAt: at, updatedAt: at })
    .returning();
  await db.insert(deckCards).values([
    { deckId: deck.id, oracleId: p.oracleId, board: "commander", collectionItemId: item.id, locked: true, addedBy: "user" },
    { deckId: deck.id, oracleId: q.oracleId, board: "main", role: "ramp", tags: ["Wincon"] },
  ]);
  await recordVersion(db, deck.id, "changes", { now: new Date("2026-11-02T00:00:00Z") });
  await db.insert(deckCards).values({ deckId: deck.id, oracleId: p.oracleId, board: "maybe" });
  await recordVersion(db, deck.id, "before-rebuild", { now: new Date("2026-11-03T00:00:00Z") });
  await db.insert(games).values({ deckId: deck.id, playedAt: "2026-11-04", result: "win", turns: 9, notes: "Close", createdAt: at });
  await db.insert(wants).values({ oracleId: q.oracleId, quantity: 2, addedAt: at });
  const [pack] = await db.insert(packages).values({ name: "Ramp", createdAt: at, updatedAt: at }).returning();
  await db.insert(packageCards).values({ packageId: pack.id, oracleId: q.oracleId });
  await db.insert(collectionEvents).values({ at, kind: "sold", oracleId: q.oracleId, printingId: q.id, quantity: -1, priceUsd: 3, detail: "Sam" });
  await db.insert(priceAlerts).values({ oracleId: p.oracleId, printingId: p.id, direction: "below", usd: 2, createdAt: at });
  await db.insert(vibes).values({ id: 1, name: "Moonlit", phrase: "moonlit night", embedding: "AAAA", likes: ["art-1"], dislikes: ["art-2"], createdAt: at, updatedAt: at });
  await db.insert(valueHistory).values([
    { date: "2026-11-01", usd: 120.5, copies: 3 },
    { date: "2026-11-02", usd: null, copies: 3 },
  ]);
  await db.insert(cards).values({ oracleId: "custom-1", name: "My Card", normName: "my card", normFrontName: "my card", typeLine: "Creature", custom: true, updatedAt: at });
  return { deck };
}

const strip = (b: Backup) => ({ ...b, exportedAt: "" });

describe("backup and restore", () => {
  let a: { db: Db; cleanup: () => void };
  let b: { db: Db; cleanup: () => void };
  beforeEach(async () => {
    a = await seededDb();
    b = await seededDb();
  });
  afterEach(() => {
    a.cleanup();
    b.cleanup();
  });

  it("round-trips: back up, restore into an empty database, back up again, and get the same", async () => {
    await fillEverything(a.db);
    // Every table a backup holds has something in it, so this test really carries each one across.
    for (const t of BACKUP_TABLES) expect((await dump(a.db, t)).length, t).toBeGreaterThan(0);

    const first = await makeBackup(a.db);
    const parsed = parseBackup(JSON.stringify(first));
    if (!parsed.ok) throw new Error(parsed.error);
    expect((await restoreBackup(b.db, parsed.backup, { online: false })).ok).toBe(true);
    const second = await makeBackup(b.db);
    expect(strip(second)).toEqual(strip(first));
    for (const t of BACKUP_TABLES) expect(await dump(b.db, t), t).toEqual(await dump(a.db, t));
    // The custom card comes too.
    expect((await b.db.select().from(cards).where(sql`${cards.custom} = 1`)).map((c) => c.name)).toEqual(["My Card"]);
  });

  it("brings back a deck's read-only link only if it's still on here", async () => {
    const { deck } = await fillEverything(a.db);
    await a.db.update(schema.decks).set({ shareToken: "aaaaaaaaaaaaaaaaaaaaaa" }).where(sql`id = ${deck.id}`);
    const parsed = parseBackup(JSON.stringify(await makeBackup(a.db)));
    if (!parsed.ok) throw new Error(parsed.error);
    const token = async () => (await a.db.select({ t: schema.decks.shareToken }).from(schema.decks).where(sql`id = ${deck.id}`))[0]?.t;
    // Still shared: the link keeps working.
    expect((await restoreBackup(a.db, parsed.backup, { online: false })).ok).toBe(true);
    expect(await token()).toBe("aaaaaaaaaaaaaaaaaaaaaa");
    // Turned off since the backup: it stays off.
    await a.db.update(schema.decks).set({ shareToken: null }).where(sql`id = ${deck.id}`);
    expect((await restoreBackup(a.db, parsed.backup, { online: false })).ok).toBe(true);
    expect(await token()).toBeNull();
  });

  it("brings back deck history, vibes and the value history, replacing what's there", async () => {
    const { deck } = await fillEverything(a.db);
    const parsed = parseBackup(JSON.stringify(await makeBackup(a.db)));
    if (!parsed.ok) throw new Error(parsed.error);
    // Restoring onto the same database: the history used to be wiped.
    await a.db.insert(vibes).values({ name: "Later", phrase: "later", embedding: "BBBB", createdAt: "t", updatedAt: "t" });
    expect((await restoreBackup(a.db, parsed.backup, { online: false })).ok).toBe(true);
    expect(await listVersions(a.db, deck.id)).toHaveLength(2);
    expect((await a.db.select().from(vibes)).map((v) => v.name)).toEqual(["Moonlit"]);
    expect(await a.db.select().from(valueHistory)).toHaveLength(2);
  });

  it("restores a backup made before history and vibes were in backups, keeping the ones here", async () => {
    const { deck } = await fillEverything(a.db);
    const old = (await makeBackup(a.db)) as Partial<Backup>;
    delete old.deckSnapshots;
    delete old.vibes;
    delete old.valueHistory;
    // A deck in this database that isn't in the old backup: its history goes with it.
    const [gone] = await a.db.insert(decks).values({ name: "Newer", commanderOracleId: deck.commanderOracleId, status: "idea", createdAt: "2026-12-01", updatedAt: "2026-12-01" }).returning();
    await a.db.insert(deckSnapshots).values({ deckId: gone.id, at: "2026-12-01", hash: "x", rows: [] });
    const parsed = parseBackup(JSON.stringify(old));
    if (!parsed.ok) throw new Error(parsed.error);
    expect((await restoreBackup(a.db, parsed.backup, { online: false })).ok).toBe(true);
    expect(await listVersions(a.db, deck.id)).toHaveLength(2);
    expect(await a.db.select().from(deckSnapshots).where(sql`${deckSnapshots.deckId} = ${gone.id}`)).toEqual([]);
    expect(await a.db.select().from(vibes)).toHaveLength(1);
    expect(await a.db.select().from(valueHistory)).toHaveLength(2);
  });

  it("keeps no history from an old backup for a different deck that happens to share its id", async () => {
    const { deck } = await fillEverything(a.db);
    const old = (await makeBackup(a.db)) as Partial<Backup>;
    delete old.deckSnapshots;
    old.decks = old.decks!.map((d) => ({ ...d, createdAt: "2020-01-01T00:00:00.000Z" }));
    const parsed = parseBackup(JSON.stringify(old));
    if (!parsed.ok) throw new Error(parsed.error);
    expect((await restoreBackup(a.db, parsed.backup, { online: false })).ok).toBe(true);
    expect(await listVersions(a.db, deck.id)).toEqual([]);
  });

  it("refuses a damaged history row", () => {
    const bad = { format: "mtg-deck-tutor-backup", version: 1, exportedAt: "x", collection: [], decks: [], deckCards: [], deckSnapshots: [{ id: 1 }] };
    const parsed = parseBackup(JSON.stringify(bad));
    expect(parsed.ok).toBe(false);
  });
});

describe("restore size limit", () => {
  it("won't unpack a file past the limit", async () => {
    const big = gzipSync(Buffer.alloc(2_000_000, 32));
    const req = () => new Request("http://x/", { method: "POST", body: big });
    await expect(uploadedText(req(), { maxBytes: 1_000_000 })).rejects.toBeInstanceOf(RangeError);
    expect((await uploadedText(req(), { maxBytes: 3_000_000 })).length).toBe(2_000_000);
    const plain = () => new Request("http://x/", { method: "POST", body: "x".repeat(2000) });
    await expect(uploadedText(plain(), { maxBytes: 1000 })).rejects.toBeInstanceOf(RangeError);
  });
});

describe("last backup", () => {
  it("is remembered, and due after two weeks or when there's never been one", async () => {
    const t = await seededDb();
    try {
      expect(await lastBackup(t.db)).toBeNull();
      expect(backupDue(null)).toBe(true);
      const now = new Date();
      await noteBackup(t.db, "nightly", now);
      const last = await lastBackup(t.db);
      expect(last).toEqual({ at: now.toISOString(), how: "nightly" });
      expect(backupDue(last, now.getTime())).toBe(false);
      expect(backupDue(last, now.getTime() + (BACKUP_DUE_DAYS + 1) * 86_400_000)).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});
