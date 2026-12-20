import type { Db } from "@/db/client";
import { cards, meta } from "@/db/schema";
import { readMeta } from "@/lib/meta";

/**
 * Every card's name and the few fields autocomplete filters on, held in memory per server.
 *
 * Name search matches anywhere in a name ("bolt" finds Lightning Bolt), which no index can serve,
 * so in SQL every keystroke read all ~40,000 cards. On a hosted database that bills rows read
 * (Turso), that adds up fast; here it's one read per server start, read again only when the card
 * data changes: every write to the cards' names, types or legality ends with noteCardsChanged(),
 * which moves `cards:version` in `meta`, and each server checks that one value at most once a minute.
 */
export type NameRow = {
  oracleId: string;
  name: string;
  normName: string;
  typeLine: string;
  imageSmall: string | null;
  colorIdentity: string;
  layout: string;
  canBeCommander: boolean;
  legalCommander: string;
  edhrecRank: number | null;
};

/** How long a server trusts its copy before checking the card data's version again. */
const CHECK_MS = 60 * 1000;
const VERSION_KEY = "cards:version";
/** A card download also stamps these when it finishes (it calls noteCardsChanged too). */
const SYNC_KEYS = ["bulk:oracle_cards:updated_at", "bulk:default_cards:updated_at"];

type Kept = { version: string; checkedAt: number; rows: Promise<NameRow[]> };
let cache = new WeakMap<Db, Kept>();

/**
 * The card data's version: changes whenever cards are added, renamed or change legality (and
 * after every card download). One `meta` read; "0" on a database that has never noted a change.
 */
export async function cardsVersion(db: Db): Promise<string> {
  const values = await Promise.all([VERSION_KEY, ...SYNC_KEYS].map((k) => readMeta(db, k)));
  return values.map((v) => v ?? "0").join("|");
}

export async function cardNameRows(db: Db, now = Date.now()): Promise<NameRow[]> {
  const hit = cache.get(db);
  if (hit && now - hit.checkedAt < CHECK_MS) return hit.rows;
  // The version is read before the rows, so rows kept under it are never older than it.
  const version = await cardsVersion(db);
  const again = cache.get(db);
  if (again && again.version === version) {
    again.checkedAt = now;
    return again.rows;
  }
  const rows = loadRows(db);
  const kept: Kept = { version, checkedAt: now, rows };
  rows.then(
    // Before the first card sync there's nothing to keep; look again next time.
    (list) => !list.length && cache.get(db) === kept && cache.delete(db),
    () => cache.get(db) === kept && cache.delete(db),
  );
  cache.set(db, kept);
  return rows;
}

function loadRows(db: Db): Promise<NameRow[]> {
  return db
    .select({
      oracleId: cards.oracleId,
      name: cards.name,
      normName: cards.normName,
      typeLine: cards.typeLine,
      imageSmall: cards.imageSmall,
      colorIdentity: cards.colorIdentity,
      layout: cards.layout,
      canBeCommander: cards.canBeCommander,
      legalCommander: cards.legalCommander,
      edhrecRank: cards.edhrecRank,
    })
    .from(cards)
    .then((list) => {
      // Most popular first (EDHREC rank, unranked last), so a search can stop at its limit.
      list.sort((a, b) => (a.edhrecRank ?? Infinity) - (b.edhrecRank ?? Infinity));
      return list;
    });
}

/** Forget this server's copy of the names (the next use reads them again). */
export function clearCardNameRows() {
  cache = new WeakMap();
}

/**
 * Cards were added or changed: move the card data's version, so every server (and every device's
 * card list, whose tag is the version) reads them again. Call it after the writes, not before.
 */
export async function noteCardsChanged(db: Pick<Db, "insert">) {
  clearCardNameRows();
  const value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await db.insert(meta).values({ key: VERSION_KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
}

/**
 * The catalogue's size (Commander-legal paper cards, and printings), counted once after each sync:
 * counting them on every Today visit read every row of both tables.
 */
export async function catalogCounts(db: Db): Promise<{ cards: number; printings: number }> {
  const value = await readMeta(db, CATALOG_KEY);
  if (value !== undefined) {
    try {
      return JSON.parse(value) as { cards: number; printings: number };
    } catch {
      // Recount below.
    }
  }
  return recountCatalog(db);
}

const CATALOG_KEY = "catalog:counts";

export async function recountCatalog(db: Db): Promise<{ cards: number; printings: number }> {
  const [c] = await db.$client.execute("SELECT count(*) AS n FROM cards WHERE legal_commander = 'legal' AND paper = 1").then((r) => r.rows);
  const [p] = await db.$client.execute("SELECT count(*) AS n FROM printings").then((r) => r.rows);
  const counts = { cards: Number(c.n), printings: Number(p.n) };
  // An empty catalogue isn't stored: the first sync will count it.
  if (counts.printings > 0) {
    const value = JSON.stringify(counts);
    await db.insert(meta).values({ key: CATALOG_KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  }
  return counts;
}
