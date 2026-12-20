import { desc, eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { deckSnapshots, type SnapshotRow } from "@/db/schema";
import { recordOf, type Game, type GameRecord } from "./games";
import { diffRows, rowsHash, type Version } from "./history";

/*
 * The Games tab's "since you last changed the deck": the record of the games logged after the deck's
 * last change, from its history (src/lib/deck/history.ts keeps a version each time the deck changes)
 * and the games' own times. "Since you changed 6 cards on 12 Dec 2026: 3 wins, 1 loss."
 */

export type LastChange = {
  /** When the change was kept (the deck is kept when it's opened after a change). */
  at: string;
  /** Cards changed in the main deck: the larger of cards in and cards out. */
  cards: number;
};

/** How many cards changed between two versions of the main deck. */
export function cardsChanged(before: readonly SnapshotRow[], after: readonly SnapshotRow[]): number {
  const d = diffRows(before, after);
  const n = (list: { quantity: number }[]) => list.reduce((s, c) => s + c.quantity, 0);
  return Math.max(n(d.added), n(d.removed));
}

/**
 * The deck's last change to its main deck, from its two newest kept versions. When the deck as it is
 * now (`current`) differs from the newest version, the change is now (not kept yet). Two rows read.
 */
export async function lastChange(db: Db, deckId: number, current: readonly SnapshotRow[], now = new Date()): Promise<LastChange | undefined> {
  const [latest, previous] = await db
    .select({ at: deckSnapshots.at, hash: deckSnapshots.hash, rows: deckSnapshots.rows })
    .from(deckSnapshots)
    .where(eq(deckSnapshots.deckId, deckId))
    .orderBy(desc(deckSnapshots.at), desc(deckSnapshots.id))
    .limit(2);
  if (!latest) return undefined;
  if (latest.hash !== rowsHash(current)) {
    const cards = cardsChanged(latest.rows, current);
    return cards ? { at: now.toISOString(), cards } : undefined;
  }
  if (!previous) return undefined;
  const cards = cardsChanged(previous.rows, latest.rows);
  return cards ? { at: latest.at, cards } : undefined;
}

export type SinceChange = { change: LastChange; record: GameRecord; before: number };

/**
 * The record of the games logged after the change (newest first, as listGames gives them). Undefined
 * when there's no change to speak of, or every game came after it (the whole record already says it).
 */
export function sinceChange(games: readonly Pick<Game, "result" | "players" | "createdAt">[], change: LastChange | undefined): SinceChange | undefined {
  if (!change) return undefined;
  const after = games.filter((g) => g.createdAt > change.at);
  const before = games.length - after.length;
  if (!before) return undefined;
  return { change, record: recordOf(after), before };
}

/** "3 wins, 1 loss", "1 win, 2 losses, 1 draw". */
export function recordWords(r: GameRecord): string {
  const parts = [`${r.wins} ${r.wins === 1 ? "win" : "wins"}`, `${r.losses} ${r.losses === 1 ? "loss" : "losses"}`];
  if (r.draws) parts.push(`${r.draws} ${r.draws === 1 ? "draw" : "draws"}`);
  return parts.join(", ");
}

/**
 * The deck as it is now, when it has changed since its newest kept version (just rebuilt, say: the
 * version after a rebuild is kept in the background once the deck is opened). For History's top row,
 * so "See changes" after a rebuild always shows them. One row read.
 */
export async function unkeptVersion(db: Db, deckId: number, current: readonly SnapshotRow[], now = new Date()): Promise<Version | undefined> {
  const [latest] = await db
    .select({ hash: deckSnapshots.hash, rows: deckSnapshots.rows })
    .from(deckSnapshots)
    .where(eq(deckSnapshots.deckId, deckId))
    .orderBy(desc(deckSnapshots.at), desc(deckSnapshots.id))
    .limit(1);
  if (!latest || latest.hash === rowsHash(current)) return undefined;
  return {
    id: 0,
    at: now.toISOString(),
    reason: "changes",
    cards: current.filter((r) => r.board === "main").reduce((n, r) => n + r.quantity, 0),
    ...diffRows(latest.rows, current),
    current: true,
  };
}
