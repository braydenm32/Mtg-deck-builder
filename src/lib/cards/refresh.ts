/**
 * Card data downloads started from inside the app (first run, the Settings button, and the weekly
 * refresh), so a hosted copy never needs `npm run sync:cards` on a command line.
 *
 * One download at a time: a lock row in `meta` stops two servers (or two taps) from syncing at
 * once. A lock older than LOCK_STALE_MS belongs to a download that died, and is taken over.
 */
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { meta } from "@/db/schema";
import { artTagsLoaded, syncArtTags } from "@/lib/aesthetic/art-tags";
import { oracleTagsLoaded, syncOracleTags } from "./oracle-tags";
import { fireAlerts } from "@/lib/prices/alerts";
import { checkpointStatement, clearCheckpoint, lastSync, PRINTING_DATA_VERSION, readCheckpoint, syncCards, VERSION_KEY, type RunControl, type SyncStage } from "./sync";
import { readMeta } from "@/lib/meta";

/** The download lock: holds the time the running download last showed it was alive (its heartbeat). */
const LOCK = "sync:running";
const ERROR = "sync:error";
/** When the art tag download last failed: it's tried again a day later, not on every page. */
const TAGS_FAILED = "art-tags:failed";
/** The same for the oracle tag download (what each card does). */
const OTAGS_FAILED = "oracle-tags:failed";
/**
 * A running download beats every few thousand rows (seconds apart). No beat for this long means its
 * server run was cut off: the lock is free again, and the next run carries on from the checkpoint.
 */
const LOCK_STALE_MS = 3 * 60 * 1000;
/** How often the heartbeat is written. */
const BEAT_MS = 10_000;
/**
 * How long one run downloads before it stops at a checkpoint for the next run to carry on. A server
 * run on Vercel ends at 300 s; against the hosted database the whole download can take longer than
 * that, and a run cut off mid-way used to leave nothing to show for it.
 */
export const RUN_BUDGET_MS = 200_000;
/** Art tags take a minute or so to download and write: they start a run only with this much of it left. */
const TAGS_NEED_MS = 60_000;
/** Refresh card data (new sets, prices) when it's older than this. */
export const REFRESH_AFTER_DAYS = 7;

export type CardDataState = {
  /** When Scryfall last published the data we hold; undefined before the first download. */
  lastSync?: string;
  /** A download is under way (its latest heartbeat). */
  runningSince?: string;
  /** The last download failed with this message. */
  error?: string;
  /** The printings were downloaded before they carried everything the app now reads (their looks), or art tags never came. */
  outdated?: boolean;
  /** Scryfall's oracle tags (what each card does) never came: the next run fetches them. Kept apart from `outdated`, which says the printings' looks or art tags are missing. */
  oracleTagsDue?: true;
  /** How far the current (or stopped) download has got. */
  progress?: { stage: SyncStage; rows: number };
  /** A download stopped part way and waits for the next run to carry on. */
  paused?: true;
};

const metaValue = readMeta;

export async function cardDataState(db: Db): Promise<CardDataState> {
  const [last, running, error, version, tags, tagsFailed, otags, otagsFailed, resume] = await Promise.all([
    lastSync(db),
    metaValue(db, LOCK),
    metaValue(db, ERROR),
    metaValue(db, VERSION_KEY),
    artTagsLoaded(db),
    metaValue(db, TAGS_FAILED),
    oracleTagsLoaded(db),
    metaValue(db, OTAGS_FAILED),
    readCheckpoint(db),
  ]);
  const live = running && Date.now() - Date.parse(running) < LOCK_STALE_MS ? running : undefined;
  const recent = (failed: string | undefined) => !!failed && Date.now() - Date.parse(failed) < 86_400_000;
  const tagsDue = !tags && !recent(tagsFailed);
  const oracleTagsDue = !otags && !recent(otagsFailed);
  return {
    lastSync: last,
    runningSince: live,
    error,
    ...(last && (version !== PRINTING_DATA_VERSION || tagsDue) ? { outdated: true } : {}),
    ...(last && oracleTagsDue ? { oracleTagsDue: true as const } : {}),
    ...(resume ? { progress: { stage: resume.stage, rows: resume.rows } } : {}),
    ...(resume && !live ? { paused: true as const } : {}),
  };
}

/** Is the card data missing or older than REFRESH_AFTER_DAYS, or did a download stop part way? */
export function needsRefresh(state: CardDataState, now = Date.now()): boolean {
  if (state.runningSince) return false;
  if (!state.lastSync || state.outdated || state.oracleTagsDue || state.paused) return true;
  return now - Date.parse(state.lastSync) > REFRESH_AFTER_DAYS * 86_400_000;
}

/** Take the download lock. False when another download holds it (and is still alive). */
export async function lockCardData(db: Db): Promise<boolean> {
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - LOCK_STALE_MS).toISOString();
  const r = await db.run(sql`
    INSERT INTO meta (key, value) VALUES (${LOCK}, ${now})
    ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE meta.value < ${stale}`);
  return r.rowsAffected > 0;
}

async function unlock(db: Db) {
  await db.delete(meta).where(eq(meta.key, LOCK));
}

export type RefreshResult =
  | { started: false; reason: "running" }
  | { started: true; ok: true; paused?: true }
  | { started: true; ok: false; error: string };

/**
 * Download Scryfall's card data now, unless a download is already running. Skips files that are
 * already current (Scryfall publishes once a day), so it's cheap to call. Stops at a checkpoint once
 * `budgetMs` has passed; calling it again carries on from there.
 */
export async function refreshCardData(db: Db, opts: { force?: boolean; budgetMs?: number; locked?: boolean } = {}): Promise<RefreshResult> {
  if (!opts.locked && !(await lockCardData(db))) return { started: false, reason: "running" };
  const started = Date.now();
  let lastBeat = started;
  const control: RunControl = {
    deadline: started + (opts.budgetMs ?? RUN_BUDGET_MS),
    beat: async () => {
      if (Date.now() - lastBeat < BEAT_MS) return;
      lastBeat = Date.now();
      // Never fails the download: on a local database the loading transaction holds the write lock.
      await db
        .update(meta)
        .set({ value: new Date().toISOString() })
        .where(eq(meta.key, LOCK))
        .catch(() => {});
    },
  };
  const log = (m: string) => console.log(`[cards] ${m} (${Math.round((Date.now() - started) / 1000)} s)`);
  const paused = async (): Promise<RefreshResult> => {
    // Progress, not failure: an old error message no longer applies.
    await db.delete(meta).where(eq(meta.key, ERROR));
    log("stopped for now; the next run carries on from here");
    return { started: true, ok: true, paused: true };
  };
  try {
    const cards = await syncCards(db, { maxAgeHours: opts.force ? undefined : 20, progress: log, control });
    if (cards.paused) return await paused();
    await db.delete(meta).where(eq(meta.key, ERROR));
    // Whether this run has done work yet: a run that has makes way for the next before a long step.
    let worked = !!cards.worked;
    // What each picture shows (Scryfall's art tags), for decks built around their art. Optional:
    // the cards are in, so a failure here is logged and tried again tomorrow.
    try {
      if (cards.worked && Date.now() > control.deadline! - TAGS_NEED_MS) {
        // Not enough of this run left for them: the next run starts with the tags.
        await checkpointStatement(db, { stage: "art_tags", updatedAt: "", rows: 0 });
        return await paused();
      }
      // A run that stopped in the oracle tags carries on there: the art tags are done.
      if ((await readCheckpoint(db))?.stage !== "oracle_tags") {
        const tags = await syncArtTags(db, { maxAgeHours: opts.force ? undefined : 20, progress: log, control });
        if (tags === "paused") return await paused();
        if (tags !== "fresh") worked = true;
        await db.delete(meta).where(eq(meta.key, TAGS_FAILED));
      }
    } catch (e) {
      console.error("[cards] art tags failed:", e);
      const at = new Date().toISOString();
      await db.insert(meta).values({ key: TAGS_FAILED, value: at }).onConflictDoUpdate({ target: meta.key, set: { value: at } });
      if ((await readCheckpoint(db))?.stage === "art_tags") await clearCheckpoint(db);
    }
    // What each card does (Scryfall's oracle tags), for otag: searches and a second opinion on roles.
    // Optional in the same way: a failure is logged and tried again tomorrow.
    try {
      if (worked && Date.now() > control.deadline! - TAGS_NEED_MS) {
        if ((await readCheckpoint(db))?.stage !== "oracle_tags") await checkpointStatement(db, { stage: "oracle_tags", updatedAt: "", rows: 0 });
        return await paused();
      }
      const otags = await syncOracleTags(db, { maxAgeHours: opts.force ? undefined : 20, progress: log, control });
      if (otags === "paused") return await paused();
      await db.delete(meta).where(eq(meta.key, OTAGS_FAILED));
    } catch (e) {
      console.error("[cards] oracle tags failed:", e);
      const at = new Date().toISOString();
      await db.insert(meta).values({ key: OTAGS_FAILED, value: at }).onConflictDoUpdate({ target: meta.key, set: { value: at } });
      if ((await readCheckpoint(db))?.stage === "oracle_tags") await clearCheckpoint(db);
    }
    // New prices for every printing: price alerts may go off.
    await fireAlerts(db);
    log("card data is up to date");
    return { started: true, ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error("[cards] download failed:", e);
    await db
      .insert(meta)
      .values({ key: ERROR, value: error })
      .onConflictDoUpdate({ target: meta.key, set: { value: error } })
      .catch(() => {});
    return { started: true, ok: false, error };
  } finally {
    await unlock(db).catch(() => {});
  }
}
