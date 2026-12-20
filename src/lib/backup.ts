import { eq, getTableColumns, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  cards,
  collectionEvents,
  collectionItems,
  deckCards,
  deckSnapshots,
  decks,
  games,
  importBatches,
  meta,
  packageCards,
  packages,
  priceAlerts,
  printings,
  unmatchedRows,
  valueHistory,
  vibes,
  wants,
} from "@/db/schema";
import { clearMatchCaches, matchIdentities } from "@/lib/cards/match";
import { getSettings, saveSettings, type AppSettings } from "@/lib/settings";
import { readMeta } from "@/lib/meta";

/**
 * A backup is everything that's yours and can't be downloaded again: the collection, the decks and
 * their cards, history and games, import history, price alerts, saved vibes, the value history and the
 * settings. Card data (cards, printings, prices) isn't in it, since Scryfall supplies that. Rows keep
 * their IDs, so decks still point at the same copies (and looks at the same vibes) after a restore.
 *
 * Every table in src/db/schema.ts is either in BACKUP_TABLES or in NOT_IN_BACKUP with its reason
 * (tests/backup.test.ts checks), so a new table can't be forgotten.
 */
export const BACKUP_FORMAT = "mtg-deck-tutor-backup";
export const BACKUP_VERSION = 1;
/**
 * The most a restore unpacks. A 10,000-card collection with 30 decks and their full history is about
 * 35 MB of JSON (measured: 8,000 copies and 8 decks with 60 versions each came to 11 MB, 0.5 MB gzipped).
 */
export const MAX_BACKUP_BYTES = 100_000_000;

type Item = typeof collectionItems.$inferSelect;
type Deck = typeof decks.$inferSelect;
type DeckCard = typeof deckCards.$inferSelect;
type CustomCardRow = typeof cards.$inferSelect;
type Batch = typeof importBatches.$inferSelect;

const { snapshot: _snapshot, changes: _changes, ...batchColumns } = getTableColumns(importBatches);
void _snapshot;
void _changes;
type Miss = typeof unmatchedRows.$inferSelect;
type Want = typeof wants.$inferSelect;
type Game = typeof games.$inferSelect;
type Pack = typeof packages.$inferSelect;
type PackCard = typeof packageCards.$inferSelect;
type Event = typeof collectionEvents.$inferSelect;
type Alert = typeof priceAlerts.$inferSelect;
type Snapshot = typeof deckSnapshots.$inferSelect;
type Vibe = typeof vibes.$inferSelect;
type ValueDay = typeof valueHistory.$inferSelect;

/** The tables a backup holds and a restore writes. */
export const BACKUP_TABLES = [
  "collection_items",
  "decks",
  "deck_cards",
  "deck_snapshots",
  "games",
  "import_batches",
  "unmatched_rows",
  "wants",
  "packages",
  "package_cards",
  "collection_events",
  "price_alerts",
  "vibes",
  "value_history",
] as const;

/** Tables left out of a backup, each with why it can go. */
export const NOT_IN_BACKUP: Record<string, string> = {
  cards: "Scryfall's card data, downloaded again; the cards you made up are in the backup (customCards).",
  printings: "Scryfall's printings, downloaded again.",
  price_history:
    "Market prices, not yours, and large (a row for each owned printing on each day its price moved, kept 400 days): after a restore the card pages' price charts start again from the next daily check.",
  price_seen: "When each printing's price was last checked: bookkeeping the next price check rebuilds.",
  meta: "Bookkeeping (download progress, caches, sign-in counters); the settings in it are in the backup as settings.",
  art_tags: "Scryfall's art tags, downloaded again.",
  oracle_tags: "Scryfall's oracle tags (what each card does), downloaded again.",
  edhrec_cache: "Copies of EDHREC pages, fetched again when needed.",
  request_keys: "Which changes from your devices have already been saved, so one sent twice isn't done twice: kept 30 days, and meaningless in another database.",
};

export type Backup = {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  settings: AppSettings;
  collection: Item[];
  decks: Deck[];
  deckCards: DeckCard[];
  importBatches: Batch[];
  unmatchedRows: Miss[];
  /** Cards you added to the want list yourself (missing in backups made before it existed). */
  wants?: Want[];
  /** Games logged with the decks (added after the first backups, so optional). */
  games?: Game[];
  /** Card packages and their cards (optional for the same reason). */
  packages?: Pack[];
  packageCards?: PackCard[];
  /** The collection's activity log, sales included (optional for the same reason). */
  collectionEvents?: Event[];
  /** Cards you made up (optional for the same reason). */
  customCards?: CustomCardRow[];
  /** Price alerts (optional for the same reason). */
  priceAlerts?: Alert[];
  /**
   * Each deck's history (optional: backups made before 20 Dec 2026 don't have it, and restoring one
   * of those keeps the history that's here for the decks it brings back).
   */
  deckSnapshots?: Snapshot[];
  /** Saved vibes (optional; restoring a backup without them keeps the ones that are here). */
  vibes?: Vibe[];
  /** The collection's value, one row a day (optional; kept as it is when missing). */
  valueHistory?: ValueDay[];
};

export type BackupCounts = { stacks: number; copies: number; decks: number; deckCards: number; imports: number };

export function backupCounts(b: Pick<Backup, "collection" | "decks" | "deckCards" | "importBatches">): BackupCounts {
  return {
    stacks: b.collection.length,
    copies: b.collection.reduce((n, r) => n + r.quantity, 0),
    decks: b.decks.length,
    deckCards: b.deckCards.length,
    imports: b.importBatches.length,
  };
}

/** What's here now, in the same counts as a backup's (a few counting queries, not the whole backup). */
export async function currentCounts(db: Db): Promise<BackupCounts> {
  const [[c], [d], [dc], [b]] = await db.batch([
    db.select({ stacks: sql<number>`count(*)`, copies: sql<number>`coalesce(sum(${collectionItems.quantity}), 0)` }).from(collectionItems),
    db.select({ n: sql<number>`count(*)` }).from(decks),
    db.select({ n: sql<number>`count(*)` }).from(deckCards),
    db.select({ n: sql<number>`count(*)` }).from(importBatches),
  ]);
  return { stacks: Number(c.stacks), copies: Number(c.copies), decks: Number(d.n), deckCards: Number(dc.n), imports: Number(b.n) };
}

export async function makeBackup(db: Db, now = new Date()): Promise<Backup> {
  const [settings, collection, deckRows, cardRows, batches, misses, wantRows, gameRows, packRows, packCardRows, eventRows, customRows, alertRows, snapRows, vibeRows, valueRows] = await Promise.all([
    getSettings(db),
    db.select().from(collectionItems).orderBy(collectionItems.id),
    db.select().from(decks).orderBy(decks.id),
    db.select().from(deckCards).orderBy(deckCards.id),
    // Every column but the undo records (megabytes, and left out of the backup anyway).
    db.select(batchColumns).from(importBatches).orderBy(importBatches.id),
    db.select().from(unmatchedRows).orderBy(unmatchedRows.id),
    db.select().from(wants).orderBy(wants.oracleId),
    db.select().from(games).orderBy(games.id),
    db.select().from(packages).orderBy(packages.id),
    db.select().from(packageCards),
    db.select().from(collectionEvents).orderBy(collectionEvents.id),
    db.select().from(cards).where(eq(cards.custom, true)),
    db.select().from(priceAlerts).orderBy(priceAlerts.id),
    db.select().from(deckSnapshots).orderBy(deckSnapshots.id),
    db.select().from(vibes).orderBy(vibes.id),
    db.select().from(valueHistory).orderBy(valueHistory.date),
  ]);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    settings,
    collection,
    decks: deckRows,
    deckCards: cardRows,
    // An import's undo records (the older snapshot of the collection as it was, the newer list of
    // what the import changed) are large and meaningless once restored, so they're left out (a
    // restored import can't be undone).
    importBatches: batches.map((b) => ({ ...b, snapshot: null, changes: null })),
    unmatchedRows: misses,
    wants: wantRows,
    games: gameRows,
    packages: packRows,
    packageCards: packCardRows,
    collectionEvents: eventRows,
    customCards: customRows,
    priceAlerts: alertRows,
    deckSnapshots: snapRows,
    vibes: vibeRows,
    valueHistory: valueRows,
  };
}

const LAST_KEY = "backup:last";

/** Note that a backup just left the app (a download or the nightly copy), for "Last backup" in Settings. */
export async function noteBackup(db: Db, how: "download" | "nightly", now = new Date()) {
  const value = JSON.stringify({ at: now.toISOString(), how });
  await db.insert(meta).values({ key: LAST_KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
}

/** When the last backup was made, or null if there's never been one. One small read. */
export async function lastBackup(db: Db): Promise<{ at: string; how: "download" | "nightly" } | null> {
  const value = await readMeta(db, LAST_KEY);
  try {
    const v = value !== undefined ? JSON.parse(value) : null;
    return v && typeof v.at === "string" && !Number.isNaN(Date.parse(v.at)) ? v : null;
  } catch {
    return null;
  }
}

/** Days after which Today suggests a fresh backup. */
export const BACKUP_DUE_DAYS = 14;

/** Whole days since a backup was made. */
export const backupDays = (at: string, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(at)) / 86_400_000));

/** How long ago a backup was made: "today", "yesterday", "3 days ago". */
export function backupAge(at: string, now = Date.now()): string {
  const days = backupDays(at, now);
  return days === 0 ? "today" : days === 1 ? "yesterday" : `${days.toLocaleString("en-AU")} days ago`;
}

/** True when the last backup is older than BACKUP_DUE_DAYS, or there's never been one. */
export function backupDue(last: { at: string } | null, now = Date.now()): boolean {
  return !last || now - Date.parse(last.at) > BACKUP_DUE_DAYS * 86_400_000;
}

// Validation: the shape every row needs, extra fields passed through (and then dropped by the insert).
const id = z.number().int().positive();
const item = z.looseObject({
  id,
  printingId: z.string().min(1),
  oracleId: z.string().min(1),
  quantity: z.number().int().min(1),
  finish: z.string(),
  condition: z.string(),
  lang: z.string(),
  location: z.string(),
  source: z.string(),
  addedAt: z.string(),
});
const deck = z.looseObject({ id, name: z.string(), commanderOracleId: z.string(), status: z.string(), createdAt: z.string(), updatedAt: z.string() });
const deckCard = z.looseObject({ id, deckId: id, oracleId: z.string(), quantity: z.number().int().min(0) });
const batch = z.looseObject({ id, source: z.string(), createdAt: z.string() });
const want = z.looseObject({ oracleId: z.string().min(1), quantity: z.number().int().min(1), addedAt: z.string() });
const game = z.looseObject({ id, deckId: id, playedAt: z.string(), result: z.enum(["win", "loss", "draw"]), createdAt: z.string() });
const pack = z.looseObject({ id, name: z.string(), createdAt: z.string(), updatedAt: z.string() });
const packCard = z.looseObject({ packageId: id, oracleId: z.string().min(1) });
const event = z.looseObject({ id, at: z.string(), kind: z.enum(["add", "import", "remove", "count", "move", "sold"]), quantity: z.number().int() });
const alert = z.looseObject({ id, oracleId: z.string().min(1), printingId: z.string().min(1), direction: z.enum(["below", "above"]), usd: z.number().positive(), createdAt: z.string() });
const miss = z.looseObject({ id, batchId: id, rowNumber: z.number().int(), reason: z.string() });
const snapshot = z.looseObject({ id, deckId: id, at: z.string(), reason: z.string(), hash: z.string(), rows: z.array(z.looseObject({ oracleId: z.string().min(1) })) });
const vibe = z.looseObject({ id, name: z.string(), phrase: z.string(), embedding: z.string(), likes: z.array(z.string()), dislikes: z.array(z.string()), createdAt: z.string(), updatedAt: z.string() });
const valueDay = z.looseObject({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), usd: z.number().nullable(), copies: z.number().int() });

const backupSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.number().int(),
  exportedAt: z.string(),
  settings: z.record(z.string(), z.unknown()).optional(),
  collection: z.array(item),
  decks: z.array(deck),
  deckCards: z.array(deckCard),
  importBatches: z.array(batch).default([]),
  unmatchedRows: z.array(miss).default([]),
  wants: z.array(want).default([]),
  games: z.array(game).default([]),
  packages: z.array(pack).default([]),
  packageCards: z.array(packCard).default([]),
  collectionEvents: z.array(event).default([]),
  customCards: z.array(z.looseObject({ oracleId: z.string().min(1), name: z.string().min(1), normName: z.string(), normFrontName: z.string(), typeLine: z.string(), updatedAt: z.string() })).default([]),
  priceAlerts: z.array(alert).default([]),
  // Left undefined when missing, so a restore can tell "none" from "not in this file".
  deckSnapshots: z.array(snapshot).optional(),
  vibes: z.array(vibe).optional(),
  valueHistory: z.array(valueDay).optional(),
});

export type ParsedBackup = { ok: true; backup: Backup; counts: BackupCounts } | { ok: false; error: string };

/** Read a backup file's text. Says what's wrong in plain words when it isn't one. */
export function parseBackup(text: string): ParsedBackup {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "That file isn’t a backup: it isn’t JSON." };
  }
  if ((json as { format?: unknown })?.format !== BACKUP_FORMAT) return { ok: false, error: "That file isn’t an MTG Deck Tutor backup." };
  if (Number((json as { version?: unknown }).version) > BACKUP_VERSION) {
    return { ok: false, error: "That backup was made by a newer version of the app. Update the app, then try again." };
  }
  const parsed = backupSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `The backup is damaged (${issue.path.join(".") || "file"}: ${issue.message}).` };
  }
  const backup = parsed.data as unknown as Backup;
  const deckIds = new Set(backup.decks.map((d) => d.id));
  const orphan = backup.deckCards.find((c) => !deckIds.has(c.deckId));
  if (orphan) return { ok: false, error: `The backup is damaged: a deck card points at deck ${orphan.deckId}, which isn’t in it.` };
  return { ok: true, backup, counts: backupCounts(backup) };
}

export type RestoreResult = { ok: true; counts: BackupCounts } | { ok: false; error: string };

/**
 * Replace the collection, decks, import history and settings with a backup's. Printings the
 * card data doesn't have yet are fetched from Scryfall first; if any still can't be found, nothing
 * is changed. Runs in one transaction, so a failure leaves everything as it was.
 */
export async function restoreBackup(db: Db, backup: Backup, opts: { online?: boolean } = {}): Promise<RestoreResult> {
  const wanted = [...new Set(backup.collection.map((r) => r.printingId))];
  const known = new Set<string>();
  for (let i = 0; i < wanted.length; i += 500) {
    const rows = await db.select({ id: printings.id }).from(printings).where(inArray(printings.id, wanted.slice(i, i + 500)));
    for (const r of rows) known.add(r.id);
  }
  const missing = wanted.filter((p) => !known.has(p));
  if (missing.length) {
    const found = await matchIdentities(
      db,
      missing.map((scryfallId) => ({ scryfallId })),
      { online: opts.online },
    );
    const still = missing.filter((_, i) => !found[i].ok);
    if (still.length) {
      return {
        ok: false,
        error: `${still.length} printing${still.length === 1 ? "" : "s"} in the backup aren’t in the card data and couldn’t be fetched from Scryfall. Download the card data from Today first, then try again. Nothing was changed.`,
      };
    }
  }

  const chunk = <T>(rows: T[], size = 200) => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, i * size + size));
  // A backup made before deck history was in backups: keep the history that's here for each deck it
  // brings back (the same deck: same id and made at the same moment). Read before anything changes.
  let keepHistoryOf: number[] | undefined;
  if (!backup.deckSnapshots) {
    const here = await db.select({ id: decks.id, createdAt: decks.createdAt }).from(decks);
    const same = new Map(backup.decks.map((d) => [d.id, d.createdAt]));
    keepHistoryOf = here.filter((d) => same.get(d.id) === d.createdAt).map((d) => d.id);
  }
  // A deck's read-only link comes back only if it's on here now: a link turned off since the backup
  // stays off (read before anything changes).
  const sharedNow = new Set(
    (await db.select({ id: decks.id, token: decks.shareToken }).from(decks).where(isNotNull(decks.shareToken))).map((d) => `${d.id}:${d.token}`),
  );
  const restored = backup.decks.map((d) => (d.shareToken && !sharedNow.has(`${d.id}:${d.shareToken}`) ? { ...d, shareToken: null } : d));
  await db.transaction(async (tx) => {
    await tx.delete(deckCards);
    await tx.delete(decks);
    await tx.delete(collectionItems);
    await tx.delete(unmatchedRows);
    await tx.delete(importBatches);
    await tx.delete(wants);
    await tx.delete(games);
    await tx.delete(packageCards);
    await tx.delete(packages);
    await tx.delete(collectionEvents);
    await tx.delete(priceAlerts);
    // Versions belong to the decks being replaced (except, for an older backup, the same decks' own).
    if (keepHistoryOf?.length) await tx.delete(deckSnapshots).where(notInArray(deckSnapshots.deckId, keepHistoryOf));
    else await tx.delete(deckSnapshots);
    if (backup.vibes) await tx.delete(vibes);
    if (backup.valueHistory) await tx.delete(valueHistory);
    for (const rows of chunk(backup.importBatches)) await tx.insert(importBatches).values(rows.map((b) => ({ ...b, snapshot: null, changes: null })));
    for (const rows of chunk(backup.unmatchedRows)) await tx.insert(unmatchedRows).values(rows);
    for (const rows of chunk(backup.collection)) await tx.insert(collectionItems).values(rows);
    for (const rows of chunk(restored)) await tx.insert(decks).values(rows);
    for (const rows of chunk(backup.deckCards)) await tx.insert(deckCards).values(rows);
    for (const rows of chunk(backup.wants ?? [])) await tx.insert(wants).values(rows);
    for (const rows of chunk(backup.games ?? [])) await tx.insert(games).values(rows);
    for (const rows of chunk(backup.packages ?? [])) await tx.insert(packages).values(rows);
    for (const rows of chunk(backup.packageCards ?? [])) await tx.insert(packageCards).values(rows);
    for (const rows of chunk(backup.collectionEvents ?? [])) await tx.insert(collectionEvents).values(rows);
    for (const rows of chunk(backup.priceAlerts ?? [])) await tx.insert(priceAlerts).values(rows);
    // A version holds a whole deck list, so fewer to a statement.
    for (const rows of chunk(backup.deckSnapshots ?? [], 20)) await tx.insert(deckSnapshots).values(rows);
    for (const rows of chunk(backup.vibes ?? [], 50)) await tx.insert(vibes).values(rows);
    for (const rows of chunk(backup.valueHistory ?? [])) await tx.insert(valueHistory).values(rows);
    // Your own cards are kept as they are here and added from the backup (a card can't be replaced while decks use it).
    for (const rows of chunk(backup.customCards ?? [])) await tx.insert(cards).values(rows.map((c) => ({ ...c, custom: true }))).onConflictDoNothing();
  });
  if (backup.settings) await saveSettings(db, backup.settings);
  await clearMatchCaches(db);
  return { ok: true, counts: backupCounts(backup) };
}
