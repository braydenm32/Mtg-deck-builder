import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, printings } from "@/db/schema";
import { normCondition, normLang, type Finish } from "@/lib/cards/identity";
import { BadRequestError, NotFoundError } from "@/lib/errors";
import type { Claim } from "@/lib/idempotency";
import { eventsStatement } from "./activity";
import { redeal, unlinkStatements } from "./deck-claims";

/**
 * Correct copies after they were added: the printing, finish, condition, language or whether
 * they're proxies. A copy keeps everything else (its place, tags, what you paid, when it came in).
 *
 * All the copies of a stack change by default, or `count` of them. Where the change makes them
 * identical to a stack you already have, they merge into it; where only some change, they become a
 * stack of their own. Decks keep their copies: a deck card holding copies of the old stack stays on
 * it while they fit, follows the changed copies otherwise, and only when neither has room does it let
 * go (its deck is dealt again). The change, its activity line and the request key's claim are one
 * batch.
 */

export type CopyChange = {
  printingId?: string;
  finish?: Finish;
  condition?: string;
  lang?: string;
  proxy?: boolean;
  /** Undoing a correction puts a guessed printing back as guessed, with its note. */
  printingConfidence?: "exact" | "guessed";
  matchNote?: string;
};

type Item = typeof collectionItems.$inferSelect;

export type CopyChangeResult = {
  /** The stack the changed copies are in now. */
  to: number;
  /** The stack they came from, when it's still there (only some changed). */
  from: number | null;
  /** How many copies changed (0 when nothing did). */
  changed: number;
  /** Decks that let go of a copy and were dealt again. */
  decks: number[];
  /** What the copies were, for Undo: the same change the other way. */
  before: Required<Omit<CopyChange, "matchNote">> & { matchNote: string };
};

const FINISH_WORD: Record<string, string> = { nonfoil: "non-foil", foil: "foil", etched: "etched" };

export async function changeCopies(db: Db, itemId: number, change: CopyChange, count?: number, claim?: Claim): Promise<CopyChangeResult> {
  const s = alias(collectionItems, "s");
  const t = alias(collectionItems, "t");
  const want = {
    printingId: change.printingId,
    finish: change.finish,
    condition: change.condition === undefined ? undefined : normCondition(change.condition),
    lang: change.lang === undefined ? undefined : normLang(change.lang),
    proxy: change.proxy,
  };
  // One round trip: the stack, the identical stack the change would merge into (if any), every deck
  // card holding copies of the card (the stack's and the target's), and the printings involved.
  const [[src], [target], holders, prints] = await db.batch([
    db.select().from(collectionItems).where(eq(collectionItems.id, itemId)),
    db
      .select({ t })
      .from(t)
      .innerJoin(s, eq(s.id, itemId))
      .where(
        and(
          ne(t.id, s.id),
          eq(t.printingId, want.printingId ?? s.printingId),
          eq(t.finish, want.finish ?? s.finish),
          eq(t.lang, want.lang ?? s.lang),
          eq(t.condition, want.condition ?? s.condition),
          eq(t.proxy, want.proxy ?? s.proxy),
          eq(t.location, s.location),
          eq(t.altered, s.altered),
          eq(t.signed, s.signed),
          eq(t.misprint, s.misprint),
          eq(t.source, s.source),
        ),
      ),
    db
      .select({ id: deckCards.id, deckId: deckCards.deckId, itemId: deckCards.collectionItemId, quantity: deckCards.quantity })
      .from(deckCards)
      .where(
        and(
          eq(deckCards.oracleId, sql`(SELECT ${collectionItems.oracleId} FROM ${collectionItems} WHERE ${collectionItems.id} = ${itemId})`),
          isNotNull(deckCards.collectionItemId),
        ),
      ),
    db
      .select({ id: printings.id, oracleId: printings.oracleId, setCode: printings.setCode, collectorNumber: printings.collectorNumber })
      .from(printings)
      .where(sql`${printings.id} IN ((SELECT ${collectionItems.printingId} FROM ${collectionItems} WHERE ${collectionItems.id} = ${itemId}), ${want.printingId ?? ""})`),
  ]);
  if (!src) throw new NotFoundError("Those copies aren't in your collection any more.");
  const newPrinting = want.printingId ? prints.find((p) => p.id === want.printingId) : undefined;
  if (want.printingId && !newPrinting) throw new BadRequestError("That printing isn't in the card data.");
  if (newPrinting && newPrinting.oracleId !== src.oracleId) throw new BadRequestError("That printing is of another card.");

  const before = {
    printingId: src.printingId,
    finish: src.finish as Finish,
    condition: src.condition,
    lang: src.lang,
    proxy: src.proxy,
    printingConfidence: src.printingConfidence === "guessed" ? ("guessed" as const) : ("exact" as const),
    matchNote: src.matchNote,
  };
  const next = {
    printingId: want.printingId ?? src.printingId,
    finish: want.finish ?? (src.finish as Finish),
    condition: want.condition ?? src.condition,
    lang: want.lang ?? src.lang,
    proxy: want.proxy ?? src.proxy,
    // Naming the printing settles a guess; Undo can put the guess back.
    printingConfidence: change.printingConfidence ?? (want.printingId ? "exact" : src.printingConfidence),
    matchNote: change.matchNote ?? (want.printingId ? "" : src.matchNote),
  };
  const sameKey = next.printingId === src.printingId && next.finish === src.finish && next.condition === src.condition && next.lang === src.lang && next.proxy === src.proxy;
  // Only settling a guess changes no copy into another kind: it's the whole stack.
  const n = sameKey ? src.quantity : Math.min(src.quantity, Math.max(1, Math.floor(count ?? src.quantity)));
  const nothing = { to: src.id, from: null, changed: 0, decks: [], before };
  if (sameKey && next.printingConfidence === src.printingConfidence && next.matchNote === src.matchNote) return nothing;

  const statements: BatchItem<"sqlite">[] = [...(claim?.(db) ?? [])];
  /** Where in the batch the new stack is made, when it is. */
  let made = -1;
  const left = src.quantity - n;
  const into = target?.t as Item | undefined;
  // The stack the changed copies end up in. A new one (some copies of a stack changing, with no
  // identical stack to join) is found by its unique key in the statements after it's made.
  const destKey = { ...next, location: src.location, altered: src.altered, signed: src.signed, misprint: src.misprint, source: src.source };
  const destId: number | ReturnType<typeof sql> = sameKey
    ? src.id
    : into
      ? into.id
      : left === 0
        ? src.id
        : sql`(SELECT ${collectionItems.id} FROM ${collectionItems} WHERE ${and(
            eq(collectionItems.printingId, destKey.printingId),
            eq(collectionItems.finish, destKey.finish),
            eq(collectionItems.lang, destKey.lang),
            eq(collectionItems.condition, destKey.condition),
            eq(collectionItems.location, destKey.location),
            eq(collectionItems.altered, destKey.altered),
            eq(collectionItems.signed, destKey.signed),
            eq(collectionItems.misprint, destKey.misprint),
            eq(collectionItems.proxy, destKey.proxy),
            eq(collectionItems.source, destKey.source),
          )})`;
  const fields = { printingId: next.printingId, finish: next.finish, condition: next.condition, lang: next.lang, proxy: next.proxy, printingConfidence: next.printingConfidence, matchNote: next.matchNote };

  // Deck cards on the old stack: those that still fit in what's left stay; the rest follow the
  // changed copies while there's room in their new stack; any left over let go.
  const mine = holders.filter((h) => h.itemId === src.id);
  const follow: number[] = [];
  const release: typeof holders = [];
  if (!sameKey && (into || left > 0)) {
    let keep = left;
    let room = (into ? into.quantity : 0) + n - holders.filter((h) => into && h.itemId === into.id).reduce((x, h) => x + h.quantity, 0);
    for (const h of [...mine].sort((a, b) => b.quantity - a.quantity)) {
      if (h.quantity <= keep) keep -= h.quantity;
      else if (h.quantity <= room) {
        room -= h.quantity;
        follow.push(h.id);
      } else release.push(h);
    }
  }

  if (sameKey || (!into && left === 0)) {
    // Every copy changes and there's nothing to merge with: the stack changes where it is.
    statements.push(db.update(collectionItems).set(fields).where(eq(collectionItems.id, src.id)));
  } else {
    if (into) {
      statements.push(
        db
          .update(collectionItems)
          .set({ quantity: into.quantity + n, ...(next.printingConfidence === "exact" && into.printingConfidence !== "exact" ? { printingConfidence: "exact", matchNote: "" } : {}) })
          .where(eq(collectionItems.id, into.id)),
      );
    } else {
      const { id: _id, updatedAt: _at, ...rest } = src;
      void _id;
      void _at;
      made = statements.length;
      statements.push(db.insert(collectionItems).values({ ...rest, ...fields, quantity: n }).returning({ id: collectionItems.id }));
    }
    if (follow.length) statements.push(db.update(deckCards).set({ collectionItemId: destId as number }).where(inArray(deckCards.id, follow)));
    statements.push(...unlinkStatements(db, release.map((h) => h.id)));
    statements.push(
      left === 0 ? db.delete(collectionItems).where(eq(collectionItems.id, src.id)) : db.update(collectionItems).set({ quantity: left }).where(eq(collectionItems.id, src.id)),
    );
  }

  const oldPrint = prints.find((p) => p.id === src.printingId);
  const label = (p?: { setCode: string; collectorNumber: string }) => (p ? `${p.setCode.toUpperCase()} #${p.collectorNumber}` : "another printing");
  const what = [
    next.printingId !== src.printingId && `${label(oldPrint)} → ${label(newPrinting)}`,
    next.finish !== src.finish && `${FINISH_WORD[src.finish] ?? src.finish} → ${FINISH_WORD[next.finish] ?? next.finish}`,
    next.condition !== src.condition && `${src.condition || "no condition"} → ${next.condition || "no condition"}`,
    next.lang !== src.lang && `${src.lang.toUpperCase()} → ${next.lang.toUpperCase()}`,
    next.proxy !== src.proxy && (next.proxy ? "now a proxy" : "no longer a proxy"),
    sameKey && next.printingConfidence === "exact" && src.printingConfidence !== "exact" && `printing confirmed: ${label(oldPrint)}`,
  ].filter(Boolean);
  const logged = eventsStatement(db, [{ kind: "change", oracleId: src.oracleId, printingId: next.printingId, quantity: n, detail: what.join(" · ") }]);
  if (logged) statements.push(logged);
  const [first, ...more] = statements;
  const out = await db.batch([first, ...more]);
  const to = typeof destId === "number" ? destId : (out[made] as { id: number }[])[0].id;
  const decks = [...new Set(release.map((h) => h.deckId))];
  await redeal(db, decks);
  return { to, from: !sameKey && left > 0 ? src.id : null, changed: n, decks, before };
}
