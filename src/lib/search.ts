import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cardNameRows } from "@/lib/cards/name-cache";
import { matchNames } from "@/lib/cards/name-search";
import { normName } from "@/lib/cards/normalize";
import { CLAIMING, STATUS_LABEL, type DeckStatus } from "@/lib/deck/status";
import type { PaletteCard } from "@/lib/palette";

export type QuickResult = {
  decks: { id: number; name: string; commander: string; status: string }[];
  cards: PaletteCard[];
};

/** How many name matches each ownership lookup checks; a later one checks four times as many. */
const FIRST_CHUNK = 250;

/**
 * What ⌘K finds on the server: your decks (by name or commander) and the cards you own (by name), each
 * card with where its copies are and how many are free of decks. Names that start with the query come
 * first, then the more popular. The full Collection search (rules text, type) is one more result in the
 * palette, "Search the collection for …".
 *
 * Card names are matched in the server's in-memory name list (src/lib/cards/name-cache.ts), so a search
 * never reads the whole `cards` table: the database is asked only about the matches, in order, a chunk
 * at a time, and reads one row per owned match up to the ones shown, then those cards' copies.
 * The decks are asked for alongside; a common search takes one ownership lookup.
 */
export async function quickSearch(db: Db, query: string, limit = 6): Promise<QuickResult> {
  const q = query.trim();
  const n = normName(q);
  if (!n) return { decks: [], cards: [] };
  const like = `%${n}%`;
  const decksQuery = db.all<{ id: number; name: string; commander: string | null; status: string }>(sql`
    SELECT d.id, d.name, c.name AS commander, d.status
    FROM decks d
    LEFT JOIN cards c ON c.oracle_id = d.commander_oracle_id
    WHERE instr(lower(d.name), ${q.toLowerCase()}) > 0 OR c.norm_name LIKE ${like}
    ORDER BY (d.status = 'retired'), (instr(lower(d.name), ${q.toLowerCase()}) = 1) DESC, d.updated_at DESC
    LIMIT ${limit}`);

  // The decks are asked for while the cards are looked up (together, one round trip of waiting).
  const decksAnswer = Promise.resolve(decksQuery);
  decksAnswer.catch(() => {});
  const names = await cardNameRows(db);
  const matches = matchNames(names, n, Infinity);
  const byId = new Map(matches.map((m) => [m.oracleId, m]));
  const rows: OwnedRow[] = [];
  let found = 0;
  for (let from = 0, size = FIRST_CHUNK; from < matches.length && found < limit; from += size, size *= 4) {
    rows.push(...(await ownedAmong(db, matches.slice(from, from + size).map((m) => m.oracleId), limit - found)));
    found = new Set(rows.map((r) => r.oracle_id)).size;
  }

  const deckRows = await decksAnswer;
  return {
    decks: deckRows.map((d) => ({
      id: Number(d.id),
      name: String(d.name),
      commander: d.commander ?? "",
      status: STATUS_LABEL[d.status as DeckStatus] ?? d.status,
    })),
    cards: cardsFromRows(rows, byId).slice(0, limit),
  };
}

type OwnedRow = { oracle_id: string; location: string; copies: number; proxies: number; in_decks: number };

/**
 * The first `limit` of `ids` (in their order) that you own, one row per card and place, with the copies
 * in building and built decks (as cardAvailability counts them). Reads one row per owned id to find
 * them, then only the shown cards' copies and deck cards.
 */
function ownedAmong(db: Db, ids: string[], limit: number) {
  const claiming = sql.join(
    CLAIMING.map((s) => sql`${s}`),
    sql`, `,
  );
  return db.all<OwnedRow>(sql`
    WITH m(oracle_id, ord) AS (SELECT value, key FROM json_each(${JSON.stringify(ids)})),
    hit AS (
      SELECT m.oracle_id, m.ord FROM m
      WHERE EXISTS (SELECT 1 FROM collection_items ci WHERE ci.oracle_id = m.oracle_id AND ci.quantity > 0)
      ORDER BY m.ord LIMIT ${Math.max(0, limit)}
    ),
    held AS (
      SELECT hit.oracle_id, COALESCE((
        SELECT SUM(dc.quantity) FROM deck_cards dc JOIN decks d ON d.id = dc.deck_id
        WHERE dc.oracle_id = hit.oracle_id AND dc.collection_item_id IS NOT NULL
          AND dc.board IN ('main', 'commander') AND d.status IN (${claiming})
      ), 0) AS in_decks
      FROM hit
    )
    SELECT hit.oracle_id, ci.location,
           SUM(ci.quantity) AS copies,
           SUM(CASE WHEN ci.proxy THEN ci.quantity ELSE 0 END) AS proxies,
           held.in_decks
    FROM hit
    JOIN held ON held.oracle_id = hit.oracle_id
    JOIN collection_items ci ON ci.oracle_id = hit.oracle_id
    GROUP BY hit.ord, ci.location
    ORDER BY hit.ord, copies DESC, ci.location`);
}

/** One palette card per owned card, in the order the rows came, with its places (most copies first). */
function cardsFromRows(rows: OwnedRow[], names: Map<string, { name: string; typeLine: string }>): PaletteCard[] {
  const out = new Map<string, PaletteCard & { places: string[] }>();
  for (const r of rows) {
    const id = String(r.oracle_id);
    const known = names.get(id);
    if (!known) continue;
    const c = out.get(id) ?? { oracleId: id, name: known.name, typeLine: known.typeLine, copies: 0, proxies: 0, free: 0, places: [] };
    c.copies += Number(r.copies);
    c.proxies += Number(r.proxies);
    c.places.push(String(r.location ?? "").trim());
    c.free = Math.max(0, c.copies - Number(r.in_decks));
    out.set(id, c);
  }
  return [...out.values()];
}
