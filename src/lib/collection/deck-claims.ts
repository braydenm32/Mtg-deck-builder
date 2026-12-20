import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, meta } from "@/db/schema";

/**
 * Decks that hold copies from a stack, and what happens to them when the stack goes or shrinks.
 *
 * A deck card that holds a copy points at its stack (`deck_cards.collection_item_id`). Several
 * decks can hold copies from one stack, as long as together they hold no more than it has
 * (placeCopies in src/lib/deck/store.ts). When a stack is removed, sold or counted down below what
 * decks hold from it, those deck cards let go of it in the same write, and their decks are dealt
 * again: each takes another free copy of the card if there is one, or shows it as missing.
 */

export type Holder = { id: number; deckId: number; itemId: number; quantity: number };

const CHUNK = 400;
const chunks = <T>(xs: T[], n = CHUNK) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * Deck cards holding copies from one stack. deck_cards has no index on the stack column, so this
 * finds them through the card's oracle id (indexed), which the stack itself names: one small query
 * that can go in the same batch as reading the stack.
 */
export function holdersOfStack(db: Db, itemId: number) {
  return db
    .select({ id: deckCards.id, deckId: deckCards.deckId, itemId: sql<number>`${deckCards.collectionItemId}`, quantity: deckCards.quantity })
    .from(deckCards)
    .where(
      and(
        eq(deckCards.oracleId, sql`(SELECT ${collectionItems.oracleId} FROM ${collectionItems} WHERE ${collectionItems.id} = ${itemId})`),
        eq(deckCards.collectionItemId, itemId),
      ),
    );
}

/**
 * The deck cards that must let go when a stack keeps only `left` copies: none while they all still
 * fit, otherwise all of them (their decks are dealt again in turn, so as many as fit take it back).
 */
export function mustRelease(holders: readonly Holder[], left: number): Holder[] {
  const held = holders.reduce((n, h) => n + h.quantity, 0);
  return held > Math.max(0, left) ? [...holders] : [];
}

/** Statements that make these deck cards stop pointing at a stack (for a batch or a transaction). */
export function unlinkStatements(db: Pick<Db, "update">, deckCardIds: number[]) {
  return chunks(deckCardIds).map((c) => db.update(deckCards).set({ collectionItemId: null }).where(inArray(deckCards.id, c)));
}

/** Run statements as one batch (one round trip to a hosted database). */
export async function runBatch(db: Db, statements: BatchItem<"sqlite">[]) {
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/**
 * Deal copies again for these decks: each deck card without a copy takes a free one if there is one,
 * else shows as missing. Decks that hold no copies (ideas, retired) just stay that way.
 */
export async function redeal(db: Db, deckIds: Iterable<number>) {
  const ids = [...new Set(deckIds)];
  if (!ids.length) return;
  // Loaded here so the collection code doesn't pull in the deck builder unless a deck is affected.
  const { placeCopies } = await import("@/lib/deck/store");
  for (const id of ids) await placeCopies(db, id);
}

/** Every deck card that holds a copy, by stack: who holds it and how many. */
export async function holdersByStack(db: Db): Promise<Map<number, Holder[]>> {
  const rows = await db
    .select({ id: deckCards.id, deckId: deckCards.deckId, itemId: deckCards.collectionItemId, quantity: deckCards.quantity })
    .from(deckCards)
    .where(isNotNull(deckCards.collectionItemId));
  const m = new Map<number, Holder[]>();
  for (const r of rows) {
    if (r.itemId === null) continue;
    const list = m.get(r.itemId) ?? [];
    list.push({ ...r, itemId: r.itemId });
    m.set(r.itemId, list);
  }
  return m;
}

const REPAIR_KEY = "repair:deck-links-1";

/**
 * One-off repair for databases from before decks let go of removed copies: deck cards pointing at a
 * stack that's gone (or at more copies than a stack has) let go, and their decks are dealt again.
 * Recorded in `meta` so it runs once; afterwards it costs one small read when the database opens.
 * Returns how many deck cards it fixed, or undefined when it had already run.
 */
export async function repairDeckLinks(db: Db): Promise<number | undefined> {
  const [done] = await db.select({ key: meta.key }).from(meta).where(eq(meta.key, REPAIR_KEY));
  if (done) return undefined;
  const rows = await db
    .select({ id: deckCards.id, deckId: deckCards.deckId, itemId: deckCards.collectionItemId, quantity: deckCards.quantity, stackQuantity: collectionItems.quantity })
    .from(deckCards)
    .leftJoin(collectionItems, eq(collectionItems.id, deckCards.collectionItemId))
    .where(isNotNull(deckCards.collectionItemId));
  const byStack = new Map<number, typeof rows>();
  for (const r of rows) byStack.set(r.itemId!, [...(byStack.get(r.itemId!) ?? []), r]);
  const release: typeof rows = [];
  for (const list of byStack.values()) {
    const left = list[0].stackQuantity ?? 0;
    if (list.reduce((n, r) => n + r.quantity, 0) > left) release.push(...list);
  }
  const value = JSON.stringify({ at: new Date().toISOString(), fixed: release.length });
  await runBatch(db, [
    ...unlinkStatements(
      db,
      release.map((r) => r.id),
    ),
    db.insert(meta).values({ key: REPAIR_KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } }),
  ]);
  await redeal(
    db,
    release.map((r) => r.deckId),
  );
  return release.length;
}
