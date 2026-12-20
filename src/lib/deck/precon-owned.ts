import { and, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, decks, meta } from "@/db/schema";
import { normName } from "@/lib/cards/normalize";
import { cardNameRows } from "@/lib/cards/name-cache";
import { inBackground } from "@/lib/background";
import { readMetas } from "@/lib/meta";
import type { Fetcher, MtgjsonDeck, PreconSummary } from "./precons";
import { weigh, type PreconOwned } from "./precon-weigh";

export { addsMost, weigh, type PreconOwned } from "./precon-weigh";
import { USER_AGENT } from "@/lib/scryfall/client";

/*
 * How much a precon adds to your collection: of its cards (basic lands aside), how many you own,
 * how many would be new to you, and how many would fill an open slot in one of your decks. Worked
 * out for the newest precons from their card lists, which are kept in `meta` (precon-cards:<file>,
 * a precon's list never changes) and fetched from MTGJSON after the response, a few a visit.
 */

/** The newest precons worked out (the ones worth weighing up to buy). */
export const NEWEST = 12;
/** Card lists fetched after one visit. */
const FETCH_PER_VISIT = 4;
const PREFIX = "precon-cards:";
const BASE = "https://mtgjson.com/api/v5";

/** A precon's card names (the commander's too), once each. */
/** A Collector's Edition has its precon's cards (foil and in other frames): "KlingonFuryCollectorSEdition_TRC" → "KlingonFury_TRC". */
export const sameCardsAs = (fileName: string) => fileName.replace(/CollectorSEdition(?=_)/, "");

export function preconNames(d: Pick<MtgjsonDeck, "commander" | "mainBoard">): string[] {
  return [...new Set([...(d.commander ?? []), ...d.mainBoard].map((c) => c.name))];
}

const getJson: Fetcher = async (url) => {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`MTGJSON ${res.status}`);
  return res.json();
};

/** Fetch and keep a precon's card list. */
export async function keepPreconCards(db: Db, fileName: string, fetcher: Fetcher = getJson): Promise<string[]> {
  const deck = ((await fetcher(`${BASE}/decks/${fileName}.json`)) as { data: MtgjsonDeck }).data;
  const names = preconNames(deck);
  const value = JSON.stringify(names);
  await db.insert(meta).values({ key: PREFIX + fileName, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  return names;
}

/**
 * The newest precons' numbers, by file name, for the ones whose card list is kept; the rest are
 * fetched after the response (so they show next time). A few reads: the kept lists (one query),
 * which of their cards you own, and which your decks have open slots for.
 */
export async function preconsOwned(db: Db, list: readonly PreconSummary[], opts: { fetcher?: Fetcher; fetchMissing?: boolean } = {}): Promise<Record<string, PreconOwned>> {
  // Each card list once: a Collector's Edition is worked out as its precon and shares its numbers.
  const files = [...new Set(list.map((p) => sameCardsAs(p.fileName)))];
  const newest = files.filter((f) => /^[A-Za-z0-9_]+$/.test(f)).slice(0, NEWEST).map((fileName) => ({ fileName }));
  if (!newest.length) return {};
  const kept = await readMetas(db, newest.map((p) => PREFIX + p.fileName));
  const missing = newest.filter((p) => !kept.has(PREFIX + p.fileName)).slice(0, FETCH_PER_VISIT);
  if (missing.length && opts.fetchMissing !== false) {
    inBackground(async () => {
      for (const p of missing) await keepPreconCards(db, p.fileName, opts.fetcher).catch(() => undefined);
    });
  }
  const lists = new Map<string, string[]>();
  for (const p of newest) {
    const v = kept.get(PREFIX + p.fileName);
    if (v) lists.set(p.fileName, JSON.parse(v) as string[]);
  }
  if (!lists.size) return {};
  const byName = new Map<string, string>();
  for (const c of await cardNameRows(db)) if (!byName.has(c.normName)) byName.set(c.normName, c.oracleId);
  const idOf = (name: string) => byName.get(normName(name)) ?? byName.get(normName(name.split(" // ")[0]));
  const ids = [...new Set([...lists.values()].flat().map(idOf).filter((x): x is string => !!x))];
  const [owned, open] = ids.length
    ? await Promise.all([
        db.selectDistinct({ id: collectionItems.oracleId }).from(collectionItems).where(inArray(collectionItems.oracleId, ids)),
        db
          .selectDistinct({ id: deckCards.oracleId })
          .from(deckCards)
          .innerJoin(decks, sql`${decks.id} = ${deckCards.deckId}`)
          .where(and(inArray(deckCards.oracleId, ids), inArray(deckCards.board, ["main", "wanted"]), isNull(deckCards.collectionItemId), ne(decks.status, "retired"))),
      ])
    : [[], []];
  const mine = new Set(owned.map((o) => o.id));
  const lacking = new Set(open.map((o) => o.id));
  const out: Record<string, PreconOwned> = {};
  for (const [file, names] of lists) {
    out[file] = weigh(
      names,
      (n) => mine.has(idOf(n) ?? ""),
      (n) => lacking.has(idOf(n) ?? ""),
    );
  }
  for (const p of list) if (!out[p.fileName] && out[sameCardsAs(p.fileName)]) out[p.fileName] = out[sameCardsAs(p.fileName)];
  return out;
}
