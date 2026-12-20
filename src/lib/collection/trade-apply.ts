import { and, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/db/client";
import { cards, collectionItems, deckCards, meta, wants } from "@/db/schema";
import { BadRequestError, NotFoundError } from "@/lib/errors";
import type { Claim } from "@/lib/idempotency";
import { readMeta } from "@/lib/meta";
import { eventsStatement, type NewEvent } from "./activity";
import { mustRelease, redeal, unlinkStatements, type Holder } from "./deck-claims";
import { PLACE_MAX_LENGTH } from "./limits";
import { resolveEntries, rewantStatements, upsertStackStatement, wantsStatements, type CollectionItem, type WantTaken } from "./service";
import { STACK_PRICE } from "./query";
import type { TradeStack } from "./trade";

/**
 * Complete a trade from the trade calculator: the copies you give leave the collection and the cards
 * you get come in, in one batch with the request key's claim, the activity lines and what Undo needs.
 * Decks holding copies you gave away let go of them and are dealt again (another free copy, or the
 * card shows as missing). Cards you get come off the want list, as any add does. One Undo (the last
 * trade's) puts it all back.
 */

export type TradeIn = {
  /** Copies you give: from which stack, how many. */
  give: { itemId: number; quantity: number }[];
  /** Cards you get, by card: a printing is guessed from the name (fix it later on the card's page). */
  get: { oracleId: string; quantity: number; finish?: "nonfoil" | "foil" | "etched" }[];
  /** Where the cards you get go ("" for no box yet). */
  location: string;
  /** Who with, or where: goes in the activity log. */
  note?: string;
};

export type TradeResult = { gave: number; got: number; decks: number[]; wanted: WantTaken[] };

/** Cards you got come into their own stacks, apart from those you added by hand. */
export const TRADE_SOURCE = "trade";
const UNDO_KEY = "trade:last";

/** The last trade, as Undo needs it: the stacks you gave from (as they were), and the stacks you got (by their key). */
type TradeUndo = {
  at: string;
  gave: { row: CollectionItem; quantity: number }[];
  got: { printingId: string; oracleId: string; finish: string; lang: string; condition: string; location: string; quantity: number }[];
  wanted: WantTaken[];
  decks: number[];
};

export async function completeTrade(db: Db, t: TradeIn, claim?: Claim, now = new Date()): Promise<TradeResult> {
  const giveIds = [...new Set(t.give.map((g) => g.itemId))];
  const getIds = [...new Set(t.get.map((g) => g.oracleId))];
  if (!giveIds.length && !getIds.length) throw new BadRequestError("The trade has no cards.");
  const location = t.location.trim().slice(0, PLACE_MAX_LENGTH);
  const note = (t.note ?? "").trim().slice(0, 200);

  // One read: the stacks you give, the deck cards holding them, the names of the cards you get, and the want list.
  const [stacks, holders, names, wantList] = await db.batch([
    db.select().from(collectionItems).where(inArray(collectionItems.id, giveIds.length ? giveIds : [-1])),
    db
      .select({ id: deckCards.id, deckId: deckCards.deckId, itemId: sql<number>`${deckCards.collectionItemId}`, quantity: deckCards.quantity })
      .from(deckCards)
      .where(inArray(deckCards.collectionItemId, giveIds.length ? giveIds : [-1])),
    db.select({ oracleId: cards.oracleId, name: cards.name }).from(cards).where(inArray(cards.oracleId, getIds.length ? getIds : [""])),
    db.select().from(wants),
  ]);
  const byId = new Map(stacks.map((s) => [s.id, s]));
  const giving = new Map<number, number>();
  for (const g of t.give) giving.set(g.itemId, (giving.get(g.itemId) ?? 0) + g.quantity);
  for (const [id, n] of giving) {
    const s = byId.get(id);
    if (!s) throw new NotFoundError("Some of the copies you're giving aren't in your collection any more.");
    if (n > s.quantity) throw new BadRequestError(`You have only ${s.quantity} of those copies.`);
  }
  const name = new Map(names.map((n) => [n.oracleId, n.name]));
  const missing = getIds.find((id) => !name.has(id));
  if (missing) throw new NotFoundError("A card you're getting isn't in the card data.");

  // The cards you get: a printing from the name, as a typed list does (marked guessed, so the card page offers to fix it).
  const { resolved } = await resolveEntries(
    db,
    t.get.map((g) => ({ identity: { name: name.get(g.oracleId)! }, quantity: g.quantity, finish: g.finish ?? "nonfoil", location })),
    { online: false },
  );
  if (resolved.length !== t.get.length) throw new BadRequestError("A card you're getting couldn't be matched to a printing.");
  const ctx = { source: TRADE_SOURCE };

  const release: Holder[] = [];
  const statements: BatchItem<"sqlite">[] = [...(claim?.(db) ?? [])];
  for (const [id, n] of giving) {
    const s = byId.get(id)!;
    const left = s.quantity - n;
    release.push(...mustRelease(holders.filter((h) => h.itemId === id), left));
    statements.push(left === 0 ? db.delete(collectionItems).where(eq(collectionItems.id, id)) : db.update(collectionItems).set({ quantity: left }).where(eq(collectionItems.id, id)));
  }
  statements.push(...unlinkStatements(db, release.map((h) => h.id)));
  for (const r of resolved) statements.push(upsertStackStatement(db, r.stack, ctx));
  const got = new Map<string, number>();
  for (const r of resolved) got.set(r.stack.oracleId, (got.get(r.stack.oracleId) ?? 0) + r.stack.quantity);
  statements.push(...wantsStatements(db, got));
  // What comes off the want list, worked out from the list just read (the statements do the same).
  const wanted: WantTaken[] = wantList.flatMap((w) => {
    const n = Math.min(w.quantity, got.get(w.oracleId) ?? 0);
    return n > 0 ? [{ oracleId: w.oracleId, quantity: n, addedAt: w.addedAt }] : [];
  });
  const detail = note ? `with ${note}` : "";
  const events: NewEvent[] = [
    ...[...giving].map(([id, n]) => ({ kind: "trade" as const, oracleId: byId.get(id)!.oracleId, printingId: byId.get(id)!.printingId, quantity: -n, detail })),
    ...resolved.map((r) => ({ kind: "trade" as const, oracleId: r.stack.oracleId, printingId: r.stack.scryfallId, quantity: r.stack.quantity, detail })),
  ];
  const logged = eventsStatement(db, events, now);
  if (logged) statements.push(logged);
  const decks = [...new Set(release.map((h) => h.deckId))];
  const undo: TradeUndo = {
    at: now.toISOString(),
    gave: [...giving].map(([id, quantity]) => ({ row: byId.get(id)!, quantity })),
    got: resolved.map((r) => ({
      printingId: r.stack.scryfallId,
      oracleId: r.stack.oracleId,
      finish: r.stack.finish,
      lang: r.stack.lang ?? "en",
      condition: r.stack.condition ?? "",
      location: r.stack.location ?? "",
      quantity: r.stack.quantity,
    })),
    wanted,
    decks,
  };
  const value = JSON.stringify(undo);
  statements.push(db.insert(meta).values({ key: UNDO_KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } }));

  const [first, ...rest] = statements;
  await db.batch([first, ...rest]);
  await redeal(db, decks);
  return { gave: [...giving.values()].reduce((a, b) => a + b, 0), got: resolved.reduce((a, r) => a + r.stack.quantity, 0), decks, wanted };
}

/**
 * Undo the last trade: the copies you gave come back (to the stack they left, or as it was), the
 * copies you got go (as many as are still there), the want list is as it was, and the decks that let
 * go of copies are dealt again. One batch. Undefined when there's no trade to undo.
 */
export async function undoTrade(db: Db, claim?: Claim, now = new Date()): Promise<{ gave: number; got: number } | undefined> {
  const raw = await readMeta(db, UNDO_KEY);
  if (!raw) return undefined;
  const u = JSON.parse(raw) as TradeUndo;
  // The stacks the trade made or added to, as they are now (by their key), and who holds copies of them.
  const keyOf = (g: TradeUndo["got"][number]) =>
    and(
      eq(collectionItems.printingId, g.printingId),
      eq(collectionItems.finish, g.finish),
      eq(collectionItems.lang, g.lang),
      eq(collectionItems.condition, g.condition),
      eq(collectionItems.location, g.location),
      eq(collectionItems.altered, false),
      eq(collectionItems.signed, false),
      eq(collectionItems.misprint, false),
      eq(collectionItems.proxy, false),
      eq(collectionItems.source, TRADE_SOURCE),
    );
  const gotNow: CollectionItem[] = [];
  if (u.got.length) {
    const [first, ...rest] = u.got.map((g) => db.select().from(collectionItems).where(keyOf(g)));
    for (const rows of await db.batch([first, ...rest])) gotNow.push(...(rows as CollectionItem[]));
  }
  const holders = gotNow.length
    ? await db
        .select({ id: deckCards.id, deckId: deckCards.deckId, itemId: sql<number>`${deckCards.collectionItemId}`, quantity: deckCards.quantity })
        .from(deckCards)
        .where(inArray(deckCards.collectionItemId, gotNow.map((s) => s.id)))
    : [];

  const statements: BatchItem<"sqlite">[] = [...(claim?.(db) ?? [])];
  const release: Holder[] = [];
  // Take back what came in, stack by stack (as many as are still there).
  const take = new Map<number, number>();
  for (const g of u.got) {
    const s = gotNow.find((x) => x.printingId === g.printingId && x.finish === g.finish && x.lang === g.lang && x.condition === g.condition && x.location === g.location);
    if (s) take.set(s.id, Math.min(s.quantity, (take.get(s.id) ?? 0) + g.quantity));
  }
  let got = 0;
  for (const [id, n] of take) {
    const s = gotNow.find((x) => x.id === id)!;
    got += n;
    release.push(...mustRelease(holders.filter((h) => h.itemId === id), s.quantity - n));
    statements.push(n >= s.quantity ? db.delete(collectionItems).where(eq(collectionItems.id, id)) : db.update(collectionItems).set({ quantity: s.quantity - n }).where(eq(collectionItems.id, id)));
  }
  statements.push(...unlinkStatements(db, release.map((h) => h.id)));
  // Put back what went out: onto the stack it left when that's still there, else as it was.
  for (const g of u.gave) {
    // Without its id: the stack may have changed since (a correction), and then they come back as they were, beside it.
    const { id: _id, updatedAt: _at, ...row } = g.row;
    void _id;
    void _at;
    statements.push(
      db
        .insert(collectionItems)
        .values({ ...row, quantity: g.quantity })
        .onConflictDoUpdate({
          target: [
            collectionItems.printingId,
            collectionItems.finish,
            collectionItems.lang,
            collectionItems.condition,
            collectionItems.location,
            collectionItems.altered,
            collectionItems.signed,
            collectionItems.misprint,
            collectionItems.proxy,
            collectionItems.source,
          ],
          set: { quantity: sql`${collectionItems.quantity} + excluded.quantity` },
        }),
    );
  }
  statements.push(...rewantStatements(db, u.wanted));
  const gave = u.gave.reduce((n, g) => n + g.quantity, 0);
  const logged = eventsStatement(db, [{ kind: "trade", quantity: gave - got, detail: "Trade undone" }], now);
  if (logged) statements.push(logged);
  statements.push(db.delete(meta).where(eq(meta.key, UNDO_KEY)));
  const [first, ...rest] = statements;
  await db.batch([first, ...rest]);
  await redeal(db, [...u.decks, ...release.map((h) => h.deckId)]);
  return { gave, got };
}

/** Your stacks of these cards, best to give first: on the for-trade list, then most free copies, then the cheapest. */
export async function tradeStacks(db: Db, oracleIds: string[]): Promise<TradeStack[]> {
  if (!oracleIds.length) return [];
  const rows = await db.all<Record<string, unknown>>(sql`
    SELECT ci.id, ci.oracle_id, p.set_code, p.collector_number, ci.finish, ci.location, ci.quantity,
           ci.quantity - COALESCE((SELECT SUM(dc.quantity) FROM deck_cards dc WHERE dc.collection_item_id = ci.id), 0) AS free,
           EXISTS (SELECT 1 FROM json_each(COALESCE(ci.tags, '[]')) WHERE lower(json_each.value) = 'trade') AS for_trade,
           (${STACK_PRICE}) AS price
    FROM collection_items ci JOIN printings p ON p.id = ci.printing_id JOIN cards c ON c.oracle_id = ci.oracle_id
    WHERE ci.oracle_id IN (${sql.join(
      oracleIds.map((o) => sql`${o}`),
      sql`, `,
    )})`);
  return rows
    .map((r) => ({
      id: Number(r.id),
      oracleId: String(r.oracle_id),
      setCode: String(r.set_code),
      collectorNumber: String(r.collector_number),
      finish: String(r.finish),
      location: String(r.location),
      quantity: Number(r.quantity),
      free: Math.max(0, Number(r.free)),
      forTrade: Boolean(r.for_trade),
      priceUsd: r.price == null ? null : Number(r.price),
    }))
    .sort((a, b) => Number(b.forTrade) - Number(a.forTrade) || b.free - a.free || (a.priceUsd ?? 0) - (b.priceUsd ?? 0) || a.id - b.id);
}

