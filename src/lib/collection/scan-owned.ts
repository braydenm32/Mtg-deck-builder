import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, decks } from "@/db/schema";
import { cardAvailability, type CardAvailability } from "@/lib/collection/availability";
import { moveItem } from "@/lib/collection/service";
import { CLAIMING, type DeckStatus } from "@/lib/deck/status";
import { NotFoundError } from "@/lib/errors";
import type { Claim } from "@/lib/idempotency";
import { scanIntoDeck } from "@/lib/scan-into";

/**
 * Scanning cards you already own (the Scan page's "Cards I own"): look one up, move the copy in your
 * hand to a box, or pull it into a deck. Nothing here adds a copy. The scanner names a printing and
 * finish; the copy moved is the best match among your copies (see pickCopy), since nothing on a card
 * says which of your identical copies it is.
 */

/** What the scanner saw: the card, its printing, finish and language. */
export type ScannedCopy = { oracleId: string; printingId: string; finish: string; lang?: string };

export type StackLite = { id: number; printingId: string; finish: string; lang: string; location: string; quantity: number; proxy: boolean };

/**
 * The copy to move to `to`: never one already there; a real card before a proxy; then the printing
 * and finish scanned, a copy no deck is using, the language; then the biggest stack. `already`: every
 * copy you have is there now. `exact`: the copy picked is the printing and finish scanned.
 */
export function pickCopy(
  stacks: readonly StackLite[],
  held: ReadonlyMap<number, number>,
  want: Omit<ScannedCopy, "oracleId">,
  to: string,
): { pick?: StackLite; exact: boolean; already: boolean; inDeck: boolean } {
  const away = stacks.filter((s) => s.location !== to && s.quantity > 0);
  if (!away.length) return { exact: false, already: stacks.length > 0, inDeck: false };
  const free = (s: StackLite) => s.quantity - (held.get(s.id) ?? 0) > 0;
  const rank = (s: StackLite) => [
    Number(!s.proxy),
    Number(s.printingId === want.printingId),
    Number(s.finish === want.finish),
    Number(free(s)),
    Number(!!want.lang && s.lang === want.lang),
    s.quantity,
    -s.id,
  ];
  const pick = [...away].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i];
    return 0;
  })[0];
  return { pick, exact: pick.printingId === want.printingId && pick.finish === want.finish, already: false, inDeck: !free(pick) };
}

/** Your copies of a card, and how many of each stack building and built decks hold. One round trip. */
async function copiesOf(db: Db, oracleId: string) {
  const [stacks, heldRows] = await db.batch([
    db
      .select({
        id: collectionItems.id,
        printingId: collectionItems.printingId,
        finish: collectionItems.finish,
        lang: collectionItems.lang,
        location: collectionItems.location,
        quantity: collectionItems.quantity,
        proxy: collectionItems.proxy,
      })
      .from(collectionItems)
      .where(eq(collectionItems.oracleId, oracleId)),
    db
      .select({ itemId: deckCards.collectionItemId, copies: sql<number>`SUM(${deckCards.quantity})` })
      .from(deckCards)
      .innerJoin(decks, eq(decks.id, deckCards.deckId))
      .where(and(eq(deckCards.oracleId, oracleId), inArray(decks.status, CLAIMING), isNotNull(deckCards.collectionItemId)))
      .groupBy(deckCards.collectionItemId),
  ]);
  const held = new Map(heldRows.map((r) => [r.itemId!, Number(r.copies)]));
  return { stacks: stacks as StackLite[], held };
}

export type MoveAnswer =
  | { already: true; location: string }
  | { already: false; from: { itemId: number; location: string }; to: { itemId: number; location: string }; exact: boolean; inDeck: boolean };

/**
 * Move one copy of the scanned card to `to` (a box or binder; "" for none), through moveItem, which
 * merges it into an identical stack there and lets a deck keep the copy it uses. Throws NotFoundError
 * when you have no copy at all. Undo is a move of one copy from `to.itemId` back to `from.location`.
 */
export async function moveScannedCopy(db: Db, card: ScannedCopy, to: string, claim?: Claim): Promise<MoveAnswer> {
  const place = to.trim();
  const { stacks, held } = await copiesOf(db, card.oracleId);
  if (!stacks.length) throw new NotFoundError("You don't have this card in your collection");
  const r = pickCopy(stacks, held, card, place);
  if (!r.pick) return { already: true, location: place };
  const dest = await moveItem(db, r.pick.id, place, 1, claim);
  if (dest === undefined) throw new NotFoundError("That copy is gone from your collection");
  return { already: false, from: { itemId: r.pick.id, location: r.pick.location }, to: { itemId: dest, location: place }, exact: r.exact, inDeck: r.inDeck };
}

export type PullAnswer = {
  /** The deck row the pull made (Undo takes it out); null when the deck already listed the card. */
  cardId: number | null;
  deck: string;
  /** The deck holds one of your copies of it now (ideas hold none). */
  held: boolean;
  /** Where the copy it holds lives. */
  from: string | null;
  status: DeckStatus;
};

/**
 * Pull the scanned card into a deck: added to its list like a card added by hand, and given one of
 * your copies where the deck holds copies (building or built). Undefined when the deck is gone.
 */
export async function pullScannedCopy(db: Db, deckId: number, oracleId: string): Promise<PullAnswer | undefined> {
  const r = await scanIntoDeck(db, deckId, oracleId);
  if (!r) return undefined;
  const [[deck], rows] = await db.batch([
    db.select({ status: decks.status }).from(decks).where(eq(decks.id, deckId)),
    db
      .select({ itemId: deckCards.collectionItemId, location: collectionItems.location })
      .from(deckCards)
      .leftJoin(collectionItems, eq(collectionItems.id, deckCards.collectionItemId))
      .where(and(eq(deckCards.deckId, deckId), eq(deckCards.oracleId, oracleId), inArray(deckCards.board, ["main", "commander"]))),
  ]);
  const holding = rows.find((x) => x.itemId !== null);
  return { ...r, held: !!holding, from: holding?.location ?? null, status: (deck?.status ?? "idea") as DeckStatus };
}

export type LookupAnswer = Pick<CardAvailability, "owned" | "free" | "proxies" | "decks" | "places" | "commanderOf"> & {
  /** Copies of the printing scanned. */
  printing: number;
};

/** Where your copies of a card are and which decks hold one. Two reads, run together. */
export async function lookUpScannedCard(db: Db, oracleId: string, printingId?: string): Promise<LookupAnswer> {
  const [avail, [same]] = await Promise.all([
    cardAvailability(db, [oracleId]),
    printingId
      ? db
          .select({ n: sql<number>`COALESCE(SUM(${collectionItems.quantity}), 0)` })
          .from(collectionItems)
          .where(and(eq(collectionItems.oracleId, oracleId), eq(collectionItems.printingId, printingId)))
      : Promise.resolve([{ n: 0 }]),
  ]);
  const a = avail.get(oracleId);
  if (!a) return { owned: 0, free: 0, proxies: 0, decks: [], places: [], commanderOf: [], printing: 0 };
  return { owned: a.owned, free: a.free, proxies: a.proxies, decks: a.decks, places: a.places, commanderOf: a.commanderOf, printing: Number(same?.n ?? 0) };
}
