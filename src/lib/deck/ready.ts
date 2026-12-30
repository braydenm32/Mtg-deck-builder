import { inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, meta } from "@/db/schema";
import { normName } from "@/lib/cards/normalize";
import { cardNameRows } from "@/lib/cards/name-cache";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { commanderSlug, edhrecEnabled, fetchIfStale } from "@/lib/edhrec/client";
import { refreshInBackground } from "@/lib/background";
import { readMeta } from "@/lib/meta";
import { COLLECTION_VERSION, DATA_VERSION, NO_VERSION } from "@/lib/versions";
import { placements } from "./store";
import type { CommanderSuggestion } from "./suggest";
import { pageSummaries, TOP_CARDS } from "./typical";

/*
 * "What can I build right now": the commanders you own, ranked by how much of a typical deck for
 * them is free in your boxes: of the 100 cards their decks on EDHREC play most, how many you own
 * with a copy no Building or Built deck holds.
 *
 * Read from what's cached of EDHREC only (each commander page's summary, a few KB), so the page
 * never waits on EDHREC; a commander whose page isn't cached yet is looked up after the response
 * (a few a visit, most played first) and shows up next time. The ranking is kept in `meta`
 * (ready:list) with the collection's and the decks' versions, so it's worked out again only after
 * your copies or decks change, or a newly fetched page arrives.
 */

const KEY = "ready:list";
/** Bump when what's kept changes shape. */
const FORMAT = 1;
/** Commanders kept in the ranking (the page shows a few, More shows the rest). */
const KEEP = 30;
/** Pages looked up after one visit: EDHREC is asked at most once a second, so about this many seconds. */
const WARM_PER_VISIT = 8;

export type ReadyCommander = CommanderSuggestion & {
  /** Of EDHREC's most played cards with it (up to 100), how many you own, and how many of those are free. */
  top: number;
  have: number;
  free: number;
};

export type ReadyList = {
  list: ReadyCommander[];
  /** Commanders you own whose EDHREC page isn't cached yet (looked up in the background). */
  waiting: number;
};

/** `missing`: the next few pages to ask EDHREC for, most played commanders first. `at`: when it was worked out. */
type Kept = { version: string; format: number; missing: string[]; at?: string } & ReadyList;

/** Of a top list, how many cards you own and how many have a free copy. Pure. */
export function readiness(top: readonly string[], have: (name: string) => { owned: number; free: number } | undefined) {
  let owned = 0;
  let free = 0;
  for (const name of top) {
    const h = have(name) ?? have(name.split(" // ")[0]);
    if (!h || h.owned <= 0) continue;
    owned++;
    if (h.free > 0) free++;
  }
  return { top: top.length, have: owned, free };
}

/** "58 of the 100 cards its decks play most are free · 13 more are in decks". */
export function readyReason(r: { top: number; have: number; free: number }): string {
  const inDecks = r.have - r.free;
  return `${r.free} of the ${r.top} cards its decks play most are free${inDecks > 0 ? ` · ${inDecks} more in decks` : ""}`;
}

/** The ranking, from the kept copy when nothing has changed since. */
export async function readyToBuild(db: Db): Promise<ReadyList> {
  const [collection = NO_VERSION, data = NO_VERSION, kept] = await Promise.all([readMeta(db, COLLECTION_VERSION), readMeta(db, DATA_VERSION), readMeta(db, KEY)]);
  const version = `${collection}|${data}`;
  if (kept) {
    try {
      const k = JSON.parse(kept) as Kept;
      if (k.version === version && k.format === FORMAT) {
        warmMissing(db, k.missing);
        return { list: k.list, waiting: k.waiting };
      }
    } catch {
      // Worked out again below.
    }
  }
  const { missing, ...result } = await workOut(db);
  const value = JSON.stringify({ version, format: FORMAT, missing, at: new Date().toISOString(), ...result } satisfies Kept);
  await db.insert(meta).values({ key: KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  warmMissing(db, missing);
  return result;
}

/** Today's daily pick is worked out again at most this often, however often your cards and decks change. */
const TODAY_FRESH_MS = 24 * 3600 * 1000;

/**
 * The kept ranking as it stands, for Today's "From your boxes": nothing is worked out here, so the
 * page never waits on it (and its three `meta` reads go with the page's others). `due`: there's none
 * yet, or it's a day old and your cards or decks have changed since; the page then has it worked out
 * after the response (refreshReady), and the next visit has it. The caller leaves out commanders
 * that lead a deck by now.
 */
export async function keptReady(db: Db, now = Date.now()): Promise<{ list: ReadyCommander[]; due: boolean }> {
  const [collection = NO_VERSION, data = NO_VERSION, kept] = await Promise.all([readMeta(db, COLLECTION_VERSION), readMeta(db, DATA_VERSION), readMeta(db, KEY)]);
  let k: Kept | undefined;
  try {
    k = kept ? (JSON.parse(kept) as Kept) : undefined;
  } catch {
    k = undefined;
  }
  if (k?.format !== FORMAT) k = undefined;
  const changed = k?.version !== `${collection}|${data}`;
  const old = !k?.at || now - Date.parse(k.at) >= TODAY_FRESH_MS;
  return { list: k?.list ?? [], due: !k || (changed && old) };
}

/** Work the ranking out after the response has gone (one run at a time). */
export function refreshReady(db: Db): boolean {
  return refreshInBackground("ready:list", () => readyToBuild(db));
}

/**
 * A newly fetched page can change the ranking: mark the kept copy as out of date, so the next visit
 * to Find a commander works it out again. The list itself stays, for Today's daily pick to read.
 */
async function forget(db: Db) {
  const [row] = await db.select({ value: meta.value }).from(meta).where(sql`${meta.key} = ${KEY}`);
  if (!row) return;
  try {
    const value = JSON.stringify({ ...(JSON.parse(row.value) as Kept), version: "" } satisfies Kept);
    await db.update(meta).set({ value }).where(sql`${meta.key} = ${KEY}`);
  } catch {
    await db.delete(meta).where(sql`${meta.key} = ${KEY}`);
  }
}

/** Owned commanders (legal, not tokens), most played first, with each one's EDHREC page key. */
async function ownedCommanders(db: Db) {
  const [owned, names] = await Promise.all([
    db
      .select({ oracleId: collectionItems.oracleId, n: sql<number>`SUM(${collectionItems.quantity})` })
      .from(collectionItems)
      .groupBy(collectionItems.oracleId),
    cardNameRows(db),
  ]);
  const counts = new Map(owned.map((o) => [o.oracleId, Number(o.n)]));
  const commanders = names
    .filter((c) => c.canBeCommander && c.legalCommander === "legal" && !NON_DECK_LAYOUTS.includes(c.layout) && (counts.get(c.oracleId) ?? 0) > 0)
    .sort((a, b) => (a.edhrecRank ?? Infinity) - (b.edhrecRank ?? Infinity) || a.name.localeCompare(b.name))
    .map((c) => ({ ...c, key: `commanders/${commanderSlug(c.name)}` }));
  return { counts, names, commanders };
}

async function workOut(db: Db): Promise<ReadyList & { missing: string[] }> {
  const [{ counts, names, commanders }, held] = await Promise.all([ownedCommanders(db), placements(db)]);
  const cachedKeys = new Set<string>();
  const summaries = await pageSummaries(db, commanders.map((c) => c.key), { answered: cachedKeys });
  const idByName = new Map<string, string>();
  for (const n of names) if (!idByName.has(n.normName)) idByName.set(n.normName, n.oracleId);
  const have = (name: string) => {
    const id = idByName.get(normName(name));
    const owned = id ? (counts.get(id) ?? 0) : 0;
    return owned ? { owned, free: owned - (held.byCard.get(id!)?.copies ?? 0) } : undefined;
  };
  const ranked = commanders
    // A commander whose every copy leads (or sits in) a Building or Built deck can't start another.
    .filter((c) => summaries.has(c.key) && (counts.get(c.oracleId) ?? 0) > (held.byCard.get(c.oracleId)?.copies ?? 0))
    .map((c) => ({ c, r: readiness(summaries.get(c.key)!.top, have) }))
    .filter((x) => x.r.top > 0)
    .sort((a, b) => b.r.free - a.r.free || b.r.have - a.r.have || a.c.name.localeCompare(b.c.name))
    .slice(0, KEEP);
  const rows = ranked.length
    ? await db
        .select({
          oracleId: cards.oracleId,
          name: cards.name,
          colorIdentity: cards.colorIdentity,
          imageSmall: cards.imageSmall,
          imageNormal: cards.imageNormal,
          manaCost: cards.manaCost,
          typeLine: cards.typeLine,
          oracleText: cards.oracleText,
          cardFaces: cards.cardFaces,
        })
        .from(cards)
        .where(inArray(cards.oracleId, ranked.map((x) => x.c.oracleId)))
    : [];
  const byId = new Map(rows.map((r) => [r.oracleId, r]));
  const list: ReadyCommander[] = ranked
    .filter((x) => byId.has(x.c.oracleId))
    .map(({ c, r }) => {
      const row = byId.get(c.oracleId)!;
      return {
        oracleId: row.oracleId,
        name: row.name,
        colorIdentity: row.colorIdentity,
        imageSmall: row.imageSmall,
        imageNormal: row.imageNormal,
        manaCost: row.manaCost,
        typeLine: row.typeLine,
        oracleText: row.oracleText,
        faces: row.cardFaces?.length ? row.cardFaces.map((f) => ({ name: f.name, manaCost: f.manaCost, typeLine: f.typeLine, oracleText: f.oracleText, imageNormal: f.imageNormal })) : null,
        owned: true,
        fitting: r.free,
        edhrecDecks: 0,
        selfFit: 0,
        score: r.free,
        reason: readyReason(r),
        ...r,
      };
    });
  // Commanders EDHREC doesn't rank have no page there: not asked for.
  const missing = edhrecEnabled() ? commanders.filter((c) => c.edhrecRank !== null && !cachedKeys.has(c.key)).map((c) => c.key) : [];
  return { list, waiting: missing.length, missing: missing.slice(0, WARM_PER_VISIT) };
}

/**
 * Ask EDHREC for a few of your commanders' pages that aren't cached, after the response (most played
 * first: they're the likeliest to have one), then forget the kept ranking so the next visit works it
 * out with them and picks the next few. One run at a time per server.
 */
function warmMissing(db: Db, keys: readonly string[]) {
  if (!keys.length) return;
  refreshInBackground("ready:warm", async () => {
    for (const key of keys) await fetchIfStale(db, key).catch(() => false);
    await forget(db);
  });
}

export { TOP_CARDS };
