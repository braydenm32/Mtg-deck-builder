import { sql, getTableColumns, type SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { cards, printings } from "@/db/schema";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { toCardRow, toPrintingRow, type CardRow, type PrintingRow } from "./rows";
import { noteCardsChanged } from "./name-cache";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Writer = Db | Tx;

/** `SET col = excluded.col` for every column except the key, for upserts. */
function excludedSet(table: SQLiteTable, skip: string[]): Record<string, SQL> {
  const set: Record<string, SQL> = {};
  for (const [key, col] of Object.entries(getTableColumns(table))) {
    if (skip.includes(key)) continue;
    set[key] = sql.raw(`excluded.\`${col.name}\``);
  }
  return set;
}

/**
 * "This row differs from the one coming in", over the columns of `set` except `skip`: the upsert's
 * WHERE, so a row that hasn't changed isn't written again. The free database plan counts every row
 * written, and most cards and printings are the same from one download to the next.
 */
function differs(table: SQLiteTable, name: string, set: Record<string, SQL>, skip: string[]): SQL {
  const columns = getTableColumns(table);
  const parts = Object.keys(set)
    .filter((key) => !skip.includes(key))
    .map((key) => sql.raw(`\`${name}\`.\`${columns[key].name}\` IS NOT excluded.\`${columns[key].name}\``));
  return sql.join(parts, sql` OR `);
}

// A card's looks, whether it has a paper printing and (when it has one) its price come from its
// printings, worked out after each download (syncCards), not from the card object; its oracle tags
// come from their own download (src/lib/cards/oracle-tags.ts). A card with no paper printing keeps
// the card object's price.
const CARD_SET: Record<string, SQL> = {
  ...excludedSet(cards, ["oracleId", "looks", "otags", "taggerRoles", "paper", "priceUsd"]),
  priceUsd: sql.raw("CASE WHEN `cards`.`paper` THEN `cards`.`price_usd` ELSE excluded.`price_usd` END"),
};
// EDHREC's rank shifts by a place or two for most cards every day (30,000 of 39,000 from one day to
// the next, 28 of them by more than 1%), and it only orders lists by popularity: a card is written
// for its rank once the rank has moved by more than 1% from the one held.
const RANK_MOVED = sql.raw(
  "(`cards`.`edhrec_rank` IS NULL) IS NOT (excluded.`edhrec_rank` IS NULL) OR abs(`cards`.`edhrec_rank` - excluded.`edhrec_rank`) * 100 > `cards`.`edhrec_rank`",
);
const CARD_DIFFERS = sql`${differs(cards, "cards", CARD_SET, ["updatedAt", "priceUsd", "edhrecRank"])} OR ${RANK_MOVED} OR (NOT \`cards\`.\`paper\` AND \`cards\`.\`price_usd\` IS NOT excluded.\`price_usd\`)`;
const PRINTING_SET = excludedSet(printings, ["id"]);
const PRINTING_DIFFERS = differs(printings, "printings", PRINTING_SET, ["updatedAt"]);

// SQLite caps bound parameters per statement (32766 in modern builds); stay well under.
const CHUNK = 200;

/** The upsert statements for `rows`, one per chunk: run them in order, or together as one batch. */
export function cardUpserts(db: Writer, rows: CardRow[]) {
  const out = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    out.push(db.insert(cards).values(rows.slice(i, i + CHUNK)).onConflictDoUpdate({ target: cards.oracleId, set: CARD_SET, setWhere: CARD_DIFFERS }));
  }
  return out;
}

export function printingUpserts(db: Writer, rows: PrintingRow[]) {
  const out = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    out.push(db.insert(printings).values(rows.slice(i, i + CHUNK)).onConflictDoUpdate({ target: printings.id, set: PRINTING_SET, setWhere: PRINTING_DIFFERS }));
  }
  return out;
}

export async function upsertCards(db: Writer, rows: CardRow[]) {
  for (const q of cardUpserts(db, rows)) await q;
}

export async function upsertPrintings(db: Writer, rows: PrintingRow[]) {
  for (const q of printingUpserts(db, rows)) await q;
}

/**
 * Store cards fetched live from the API (e.g. a non-English printing that isn't in the
 * Default Cards bulk file). Adds the printing, and the oracle card only if we don't have it:
 * Scryfall keeps English oracle text on every printing, so this never clobbers good data.
 */
export async function storeScryfallCards(db: Writer, list: ScryfallCard[]) {
  const now = new Date().toISOString();
  await upsertPrintings(
    db,
    list.map((c) => toPrintingRow(c, now)).filter((r): r is PrintingRow => !!r),
  );
  const cardRows = list.map((c) => toCardRow(c, now)).filter((r): r is CardRow => !!r);
  for (let i = 0; i < cardRows.length; i += CHUNK) {
    await db.insert(cards).values(cardRows.slice(i, i + CHUNK)).onConflictDoNothing();
  }
  if (cardRows.length) await noteCardsChanged(db);
}
