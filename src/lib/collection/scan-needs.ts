import { and, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, deckCards, decks, wants } from "@/db/schema";
import { isBasicLand } from "@/lib/deck/build";
import { CLAIMING, type DeckStatus } from "@/lib/deck/status";
import type { ScanCues } from "./scan-cues";

/**
 * The cues the scanner needs for a whole session, read once when the Scan page opens: the want list,
 * and the cards your active decks are missing. A deck that holds copies (building, built) is missing
 * a card when no copy of yours is free for it; an idea holds none, so it is only missing cards you
 * don't own at all. Basic lands are left out. Two reads in one round trip: the deck rows of active
 * decks that hold no copy (each checked through the card's index on copies and deck rows) and the
 * want list, never the whole card or printing tables.
 */
export async function loadScanCues(db: Db): Promise<ScanCues> {
  // As the deck pages count it (deckView in src/lib/deck/store.ts): a deck that holds copies lacks a
  // card when you have no copy that building and built decks haven't taken; an idea, when you own none.
  const owned = sql`(SELECT COALESCE(SUM(${collectionItems.quantity}), 0) FROM ${collectionItems} WHERE ${collectionItems.oracleId} = ${deckCards.oracleId})`;
  const placed = sql`(SELECT COALESCE(SUM(dc2.quantity), 0) FROM deck_cards dc2 JOIN decks d2 ON d2.id = dc2.deck_id WHERE dc2.oracle_id = ${deckCards.oracleId} AND dc2.collection_item_id IS NOT NULL AND d2.status IN ('building', 'built'))`;
  const [rows, wanted] = await db.batch([
    db
      .select({ oracleId: deckCards.oracleId, deckId: decks.id, deck: decks.name, status: decks.status, card: cards.name })
      .from(deckCards)
      .innerJoin(decks, eq(decks.id, deckCards.deckId))
      .innerJoin(cards, eq(cards.oracleId, deckCards.oracleId))
      .where(
        and(
          ne(decks.status, "retired"),
          inArray(deckCards.board, ["commander", "main", "wanted"]),
          isNull(deckCards.collectionItemId),
          sql`((${inArray(decks.status, CLAIMING)} AND ${owned} <= ${placed}) OR (${notInArray(decks.status, CLAIMING)} AND ${owned} = 0))`,
        ),
      )
      .orderBy(decks.updatedAt),
    db.select({ oracleId: wants.oracleId, quantity: wants.quantity }).from(wants),
  ]);
  const out: ScanCues = { decks: [], needs: {}, wants: {} };
  const index = new Map<number, number>();
  // Most recently changed deck first: the one to name when several need a card.
  for (const r of [...rows].reverse()) {
    if (isBasicLand(r.card)) continue;
    let i = index.get(r.deckId);
    if (i === undefined) {
      i = out.decks.push({ id: r.deckId, name: r.deck, claims: CLAIMING.includes(r.status as DeckStatus) }) - 1;
      index.set(r.deckId, i);
    }
    const list = (out.needs[r.oracleId] ??= []);
    if (!list.includes(i)) list.push(i);
  }
  // A deck that holds copies is the one to name first: it's being put together from real cards.
  for (const list of Object.values(out.needs)) list.sort((a, b) => Number(out.decks[b].claims) - Number(out.decks[a].claims));
  for (const w of wanted) if (w.quantity > 0) out.wants[w.oracleId] = w.quantity;
  return out;
}
