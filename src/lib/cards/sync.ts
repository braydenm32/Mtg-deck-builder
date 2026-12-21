import fs from "node:fs";
import readline from "node:readline";
import { pipeline, Readable } from "node:stream";
import zlib from "node:zlib";
import streamArray from "stream-json/streamers/stream-array.js";
import { eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { isRemote, type Db } from "@/db/client";
import { meta } from "@/db/schema";
import { listBulkData, USER_AGENT, type ScryfallCard } from "@/lib/scryfall/client";
import { toCardRow, toPrintingRow, type CardRow, type PrintingRow } from "./rows";
import { cardUpserts, printingUpserts } from "./store";
import { clearMatchCaches } from "./match";
import { recountCatalog } from "./name-cache";
import { readMeta } from "@/lib/meta";
import { bulkWrite } from "@/lib/versions";

/**
 * Bulk files we load:
 * - oracle_cards: one object per gameplay card -> `cards`
 * - default_cards: every paper/digital printing in English (or its only language) -> `printings`
 * Non-English printings outside default_cards are fetched on demand when a collection needs them.
 */
export type BulkType = "oracle_cards" | "default_cards";

/**
 * Bumped when `printings` gains data the download has to fill in (looks and art IDs: "looks-1"). A
 * database holding an older version downloads the printings again even when they're fresh.
 */
export const PRINTING_DATA_VERSION = "looks-1";
export const VERSION_KEY = "bulk:default_cards:version";

export type SyncProgress = (msg: string) => void;

/**
 * Readers of these streams see their errors through `for await`; this listener only stops an error
 * from crashing the server when nobody is reading any more (a download stopped part way on purpose).
 */
const quiet = <T extends { on(event: "error", fn: () => void): unknown }>(s: T): T => (s.on("error", () => {}), s);
/** `a.pipe(b)`, but an error in `a` also ends `b` (with the error), so a reader of `b` never waits forever. */
const pipeInto = <T extends NodeJS.WritableStream & NodeJS.ReadableStream>(a: Readable, b: T): T => (pipeline(a, b, () => {}), quiet(b));

/** Wrap a byte stream so gzip data (magic bytes 1f 8b) is decompressed and plain data passes through. */
async function maybeGunzip(input: Readable): Promise<Readable> {
  const iterator = input[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) return Readable.from([]);
  const head = Buffer.from(first.value);
  async function* rest() {
    yield head;
    for (let r = await iterator.next(); !r.done; r = await iterator.next()) yield r.value;
  }
  const joined = quiet(Readable.from(rest()));
  return head[0] === 0x1f && head[1] === 0x8b ? pipeInto(joined, zlib.createGunzip()) : joined;
}

/**
 * Stream card objects from a bulk file: a URL or local path, JSON array or JSON Lines,
 * optionally gzipped. Scryfall currently serves `.jsonl.gz`; older dumps were JSON arrays.
 */
export async function* readBulk(source: string): AsyncGenerator<ScryfallCard> {
  let raw: Readable;
  if (/^https?:/.test(source)) {
    const res = await fetch(source, { headers: { "User-Agent": USER_AGENT, Accept: "*/*" } });
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${source}`);
    raw = quiet(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream));
  } else {
    raw = quiet(fs.createReadStream(source));
  }
  try {
    yield* parseBulk(await maybeGunzip(raw));
  } finally {
    // A reader that stops part way (a paused download) lets go of the connection.
    raw.destroy();
  }
}

async function* parseBulk(input: Readable): AsyncGenerator<ScryfallCard> {

  // Peek at the first non-space character: "[" means a JSON array, anything else JSON Lines.
  const iterator = input[Symbol.asyncIterator]();
  let first = await iterator.next();
  while (!first.done && Buffer.from(first.value).toString("utf8").trim() === "") first = await iterator.next();
  if (first.done) return;
  const head = Buffer.from(first.value);
  async function* rest() {
    yield head;
    for (let r = await iterator.next(); !r.done; r = await iterator.next()) yield r.value;
  }
  const body = quiet(Readable.from(rest()));

  if (head.toString("utf8").trimStart().startsWith("[")) {
    const items = pipeInto(body, streamArray.withParserAsStream());
    for await (const item of items as AsyncIterable<{ value: ScryfallCard }>) yield item.value;
    return;
  }
  const lines = quiet(readline.createInterface({ input: body, crlfDelay: Infinity }));
  for await (const line of lines) {
    const t = line.trim();
    if (t) yield JSON.parse(t) as ScryfallCard;
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * A download in a hosted app has to fit inside one server run (five minutes on Vercel), and against a
 * hosted database it may not. So it goes in steps, and after every step it notes how far it got (a
 * checkpoint in `meta`, written in the same batch as the rows, so the two always agree). A run that
 * stops, on purpose at its deadline or because the server cut it off, carries on from there next time.
 */
export const RESUME_KEY = "sync:resume";
/** Oracle cards whose representative printing is digital, noted while loading oracle_cards (see `syncCards`). */
const DIGITAL_KEY = "sync:digital";

export type SyncStage = BulkType | "finish" | "art_tags" | "oracle_tags";
export type Checkpoint = {
  stage: SyncStage;
  /** Which Scryfall file the rows came from: a resumed load must read the same one. */
  updatedAt: string;
  /** Rows (or batches, for art tags; chunks, for finish) already written. */
  rows: number;
  /** Art tags only: the mark their rows carry, so tags from before a pause aren't taken as dropped. */
  stamp?: string;
};

/** How a run is kept within its time and shows it's alive. */
export type RunControl = {
  /** Stop between batches once this time (ms) has passed; the next run carries on. */
  deadline?: number;
  /** Called every few thousand rows, written or skipped: the download is alive. */
  beat?: () => Promise<void>;
};

export const outOfTime = (control?: RunControl) => control?.deadline !== undefined && Date.now() > control.deadline;

export function checkpointStatement(db: Db | Tx, c: Checkpoint) {
  const value = JSON.stringify(c);
  return db.insert(meta).values({ key: RESUME_KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
}

export async function readCheckpoint(db: Db): Promise<Checkpoint | undefined> {
  const value = await readMeta(db, RESUME_KEY);
  if (value === undefined) return undefined;
  try {
    const c = JSON.parse(value) as Checkpoint;
    return typeof c?.stage === "string" && typeof c.rows === "number" ? c : undefined;
  } catch {
    return undefined;
  }
}

export async function clearCheckpoint(db: Db) {
  await db.delete(meta).where(eq(meta.key, RESUME_KEY));
}

/** Run statements together: one round trip on a hosted database (applied atomically), in order on a local one. */
async function runBatch(db: Db | Tx, items: BatchItem<"sqlite">[], remote: boolean) {
  if (!items.length) return;
  if (remote) {
    const [first, ...rest] = items;
    await (db as Db).batch([first, ...rest]);
  } else {
    for (const q of items) await q;
  }
}

const BATCH_ROWS = 2000;

async function loadInto<Row>(
  db: Db,
  source: string,
  toRow: (c: ScryfallCard, now: string) => Row | undefined,
  statements: (db: Db | Tx, rows: Row[]) => BatchItem<"sqlite">[],
  keep: (c: ScryfallCard) => boolean,
  progress: SyncProgress,
  label: string,
  opts: {
    seen?: (c: ScryfallCard) => void;
    /** Rows already written by an earlier run (read past, not written again). */
    skip?: number;
    /** The checkpoint to write with each batch, given the rows written so far. */
    checkpoint?: (rows: number) => Checkpoint;
    control?: RunControl;
  } = {},
): Promise<{ count: number; paused: boolean }> {
  const now = new Date().toISOString();
  const skip = opts.skip ?? 0;
  const remote = isRemote(db);
  let count = 0;
  let paused = false;
  if (skip) progress(`${label}: carrying on after ${skip.toLocaleString()} rows`);
  const run = async (writer: Db | Tx) => {
    let buffer: Row[] = [];
    const write = async () => {
      const done = count + buffer.length;
      // One move of the collection's version for the batch, not one a row (bulkWrite).
      const items = bulkWrite(writer, statements(writer, buffer));
      if (opts.checkpoint) items.push(checkpointStatement(writer, opts.checkpoint(done)));
      await runBatch(writer, items, remote);
      count = done;
      buffer = [];
      if (count % 20000 === 0) progress(`${label}: ${count.toLocaleString()} rows`);
      await opts.control?.beat?.();
    };
    for await (const card of readBulk(source)) {
      if (!keep(card)) continue;
      opts.seen?.(card);
      const row = toRow(card, now);
      if (!row) continue;
      if (count < skip) {
        // Written by an earlier run: read past it (the file's order is the same).
        count++;
        if (count % BATCH_ROWS === 0) await opts.control?.beat?.();
        continue;
      }
      buffer.push(row);
      if (buffer.length >= BATCH_ROWS) {
        await write();
        if (outOfTime(opts.control)) {
          paused = true;
          break;
        }
      }
    }
    if (!paused && buffer.length) await write();
  };
  if (remote) {
    // A hosted database: one batch (one round trip, applied atomically) per 2,000 rows. A single
    // transaction across the whole download would hold the write lock for a minute or more, and
    // the server rolls back long-held locks when anything else writes. Upserts are idempotent, and
    // the checkpoint rides in the same batch as its rows, so an interrupted sync carries on cleanly.
    await run(db);
  } else {
    await db.transaction((tx) => run(tx));
  }
  progress(paused ? `${label}: paused after ${count.toLocaleString()} rows` : `${label}: ${count.toLocaleString()} rows done`);
  return { count, paused };
}

/** Paper printings only: Arena/MTGO-only printings can't be in a physical collection. */
const isPaper = (c: ScryfallCard) => !c.digital;
const all = () => true;

export type SyncOptions = {
  /** Use local files instead of downloading (paths to oracle_cards / default_cards JSON). */
  files?: Partial<Record<BulkType, string>>;
  /** Skip a download if the stored copy is at least this fresh. */
  maxAgeHours?: number;
  progress?: SyncProgress;
  /** Time limit and heartbeat for a run inside the app (see RunControl); none for the command line. */
  control?: RunControl;
};

export type SyncResult = Partial<Record<BulkType, number | "fresh">> & {
  /** Stopped at its deadline with work left; the checkpoint says where to carry on. */
  paused?: true;
  /** Something was written (a load or the finishing pass), not only checked as current. */
  worked?: true;
};

/** The finishing pass goes through the cards in 16 slices (by the first character of their ID). */
const FINISH_SLICES = 16;
function sliceOf(table: string, i: number): string {
  const lo = i === 0 ? undefined : i.toString(16);
  const hi = i === FINISH_SLICES - 1 ? undefined : (i + 1).toString(16);
  // Fixed text (a hex digit), not user input.
  return [lo === undefined ? "1" : `${table}.oracle_id >= '${lo}'`, hi === undefined ? "1" : `${table}.oracle_id < '${hi}'`].join(" AND ");
}
const slice = (i: number) => sql.raw(sliceOf("cards", i));

export async function syncCards(db: Db, opts: SyncOptions = {}): Promise<SyncResult> {
  const progress = opts.progress ?? (() => {});
  const control = opts.control;
  const remote = isRemote(db);
  const sources: Record<BulkType, { uri: string; updatedAt: string }> = {} as never;

  if (opts.files?.oracle_cards && opts.files?.default_cards) {
    for (const t of ["oracle_cards", "default_cards"] as const) {
      sources[t] = { uri: opts.files[t]!, updatedAt: new Date().toISOString() };
    }
  } else {
    const list = await listBulkData();
    for (const t of ["oracle_cards", "default_cards"] as const) {
      const item = list.find((b) => b.type === t);
      if (!item) throw new Error(`Scryfall bulk-data has no ${t} entry`);
      const uri = opts.files?.[t] ?? item.jsonl_download_uri ?? item.download_uri;
      if (!uri) throw new Error(`Scryfall bulk-data entry ${t} has no download URL`);
      sources[t] = { uri, updatedAt: item.updated_at };
    }
  }

  const results: SyncResult = {};
  const resume = await readCheckpoint(db);
  // The finishing pass (prices, looks, paper) is due after any load, or when a run stopped inside it.
  let finishFrom = resume?.stage === "finish" ? resume.rows : undefined;
  // Oracle cards whose representative printing is digital (e.g. Lotus Petal from Tempest Remastered).
  // We keep every oracle card, then take their image from a paper printing below.
  const digitalRepresentative: string[] = [];
  const noteDigital = (c: ScryfallCard) => {
    if (c.digital) {
      const id = c.oracle_id ?? c.card_faces?.[0]?.oracle_id;
      if (id) digitalRepresentative.push(id);
    }
  };
  const [storedVersion] = await db.select().from(meta).where(eq(meta.key, VERSION_KEY));
  for (const t of ["oracle_cards", "default_cards"] as const) {
    const key = `bulk:${t}:updated_at`;
    // A load an earlier run stopped part way through, from the same file: carry on from there.
    const carryOn = resume?.stage === t && resume.updatedAt === sources[t].updatedAt ? resume.rows : undefined;
    const [stored] = await db.select().from(meta).where(eq(meta.key, key));
    const outdated = t === "default_cards" && storedVersion?.value !== PRINTING_DATA_VERSION;
    if (carryOn === undefined && stored && opts.maxAgeHours !== undefined && !outdated) {
      const ageH = (Date.now() - Date.parse(stored.value)) / 3_600_000;
      if (stored.value === sources[t].updatedAt || ageH < opts.maxAgeHours) {
        progress(`${t}: already up to date (${stored.value})`);
        results[t] = "fresh";
        continue;
      }
    }
    // Every run gets something written before it may stop, so runs always make headway.
    if (results.worked && outOfTime(control)) return { ...results, paused: true };
    progress(`${t}: loading from ${sources[t].uri}`);
    const updatedAt = sources[t].updatedAt;
    // From here on this load is what the download is doing (and where a cut-off run carries on).
    if (carryOn === undefined) await checkpointStatement(db, { stage: t, updatedAt, rows: 0 });
    const common = { skip: carryOn, control, checkpoint: (rows: number): Checkpoint => ({ stage: t, updatedAt, rows }) };
    const loaded =
      t === "oracle_cards"
        ? await loadInto<CardRow>(db, sources[t].uri, toCardRow, cardUpserts, all, progress, t, { ...common, seen: noteDigital })
        : await loadInto<PrintingRow>(db, sources[t].uri, toPrintingRow, printingUpserts, isPaper, progress, t, common);
    if (loaded.paused) return { ...results, [t]: loaded.count, paused: true, worked: true };
    results[t] = loaded.count;
    results.worked = true;
    // Done: mark the file as held and the finishing pass as due, together.
    const upsertMeta = (k: string, value: string) => db.insert(meta).values({ key: k, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
    const done: BatchItem<"sqlite">[] = [upsertMeta(key, updatedAt), checkpointStatement(db, { stage: "finish", updatedAt: "", rows: 0 })];
    if (t === "default_cards") done.push(upsertMeta(VERSION_KEY, PRINTING_DATA_VERSION));
    if (t === "oracle_cards") done.push(upsertMeta(DIGITAL_KEY, JSON.stringify(digitalRepresentative)));
    await runBatch(db, done, remote);
    finishFrom = 0;
  }

  if (finishFrom === undefined) return results;
  await clearMatchCaches(db);

  if (finishFrom === 0) {
    const [row] = await db.select().from(meta).where(eq(meta.key, DIGITAL_KEY));
    const digital: string[] = row ? JSON.parse(row.value) : [];
    for (let i = 0; i < digital.length; i += 500) {
      const ids = digital.slice(i, i + 500);
      await db.run(sql`
        UPDATE cards SET
          image_normal = COALESCE((SELECT p.image_normal FROM printings p WHERE p.oracle_id = cards.oracle_id AND p.lang = 'en'
                                   ORDER BY p.released_at DESC LIMIT 1), image_normal),
          image_small = COALESCE((SELECT p.image_small FROM printings p WHERE p.oracle_id = cards.oracle_id AND p.lang = 'en'
                                  ORDER BY p.released_at DESC LIMIT 1), image_small)
        WHERE oracle_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
    }
  }

  // Which cards have a paper printing; the cheapest printing price per card, for "missing cards"
  // costs; and every look its printings have, so the builder can tell a card comes full art without
  // reading its printings. A slice of the cards at a time, so a run can stop between slices.
  for (let i = finishFrom; i < FINISH_SLICES; i++) {
    if (results.worked && outOfTime(control)) return { ...results, paused: true };
    // One move of the collection's version for the slice, not one for each price that changed (bulkWrite).
    const writes = bulkWrite(db, [
      // Each only where the answer differs from what the card holds: an unchanged card isn't written.
      db.run(sql`
        UPDATE cards SET paper = EXISTS (SELECT 1 FROM printings p WHERE p.oracle_id = cards.oracle_id)
        WHERE ${slice(i)} AND paper IS NOT EXISTS (SELECT 1 FROM printings p WHERE p.oracle_id = cards.oracle_id)`),
      db.run(sql`
        UPDATE cards SET price_usd = d.price, looks = d.looks
        FROM (
          SELECT c.oracle_id AS id,
            (SELECT MIN(COALESCE(p.price_usd, p.price_usd_foil, p.price_usd_etched)) FROM printings p WHERE p.oracle_id = c.oracle_id) AS price,
            COALESCE((SELECT json_group_array(DISTINCT j.value) FROM printings p, json_each(p.looks) j WHERE p.oracle_id = c.oracle_id), '[]') AS looks
          FROM cards c
          WHERE ${sql.raw(sliceOf("c", i))} AND EXISTS (SELECT 1 FROM printings p WHERE p.oracle_id = c.oracle_id)
        ) AS d
        WHERE cards.oracle_id = d.id AND (cards.price_usd IS NOT d.price OR cards.looks IS NOT d.looks)`),
    ]);
    await runBatch(db, [...writes, checkpointStatement(db, { stage: "finish", updatedAt: "", rows: i + 1 })], remote);
    results.worked = true;
    await control?.beat?.();
  }

  await recountCatalog(db);
  await clearCheckpoint(db);
  return results;
}

export async function lastSync(db: Db): Promise<string | undefined> {
  return readMeta(db, "bulk:default_cards:updated_at");
}
