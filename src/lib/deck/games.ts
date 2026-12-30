import { count, desc, eq, max, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { decks, games } from "@/db/schema";
import { NotFoundError } from "@/lib/errors";
import type { Claim } from "@/lib/idempotency";
import { NAME_MAX, pairsToPod, tablePairs, type Pod } from "./pod";

/** The game log: games played with each deck, and its win rate against an even share of the pod. */

export type Game = typeof games.$inferSelect;
export type GameResult = Game["result"];

export type { GameEnd, Pod } from "./pod";

/**
 * How a game ended, from the life counter. Read forgivingly: a summary that doesn't fit is left out
 * and the game is still logged (the device's outbox drops a game the server answers 400).
 */
const endSchema = z.object({
  players: z
    .array(
      z.object({
        name: z.string().trim().max(60),
        life: z.number().int(),
        poison: z.number().int().min(0).optional(),
        out: z.number().int().min(1).optional(),
        why: z.enum(["life", "poison", "commander"]).optional(),
        commander: z.string().trim().max(141).optional(),
      }),
    )
    .min(2)
    .max(8),
  damage: z.array(z.tuple([z.number().int().min(0).max(7), z.number().int().min(0).max(7), z.number().int().min(1)])).max(56).optional(),
});

export const podSchema = z.object({
  seat: z.number().int().min(1).max(8).optional(),
  opponents: z.array(z.string().trim().max(141)).max(7).optional(),
  // Who was playing them. Read as forgivingly as the ending: names that don't fit are left out.
  who: z.array(z.string().trim().max(NAME_MAX)).max(7).optional().catch(undefined),
  end: endSchema.optional().catch(undefined),
});

export const logGameSchema = z.object({
  playedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  result: z.enum(["win", "loss", "draw"]),
  players: z.number().int().min(2).max(8).default(4),
  turns: z.number().int().min(1).max(60).nullable().optional(),
  notes: z.string().trim().max(500).default(""),
  pod: podSchema.nullable().optional(),
});
export type LogGame = z.input<typeof logGameSchema>;

/**
 * The pod as it's kept: a seat inside the pod, the other players' commanders and names (a place with
 * neither is dropped, at most one per other player), how the game ended when the life counter said
 * (one entry a player), or null when nothing was noted.
 */
export function cleanPod(pod: Pod | null | undefined, players: number): Pod | null {
  if (!pod) return null;
  const out: Pod = {};
  if (pod.seat && pod.seat >= 1 && pod.seat <= players) out.seat = pod.seat;
  Object.assign(out, pairsToPod(tablePairs(pod, players - 1)));
  if (pod.end && pod.end.players.length === players) {
    const damage = (pod.end.damage ?? []).filter(([to, from]) => to < players && from < players && to !== from);
    out.end = { players: pod.end.players.map(({ commander, ...p }) => (commander ? { ...p, commander } : p)), ...(damage.length ? { damage } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Log a game. `claim` (src/lib/idempotency.ts) goes in the same batch as the insert, so a game sent
 * again from the device's outbox with the same key is logged once. Throws NotFoundError for a deck
 * that's gone (the outbox drops the game rather than trying again).
 */
export async function logGame(db: Db, deckId: number, input: LogGame, now = new Date(), claim?: Claim): Promise<Game> {
  const g = logGameSchema.parse(input);
  const [deck] = await db.select({ id: decks.id }).from(decks).where(eq(decks.id, deckId));
  if (!deck) throw new NotFoundError("That deck isn’t there any more");
  const insert = db
    .insert(games)
    .values({ deckId, playedAt: g.playedAt, result: g.result, players: g.players, turns: g.turns ?? null, notes: g.notes, pod: cleanPod(g.pod, g.players), createdAt: now.toISOString() })
    .returning();
  const extra = claim?.(db) ?? [];
  if (!extra.length) return (await insert)[0];
  const [rows] = await db.batch([insert, ...extra]);
  return rows[0];
}

/** Remove a game; returns it so it can be put back (Undo). */
export async function deleteGame(db: Db, gameId: number): Promise<Game | undefined> {
  const [row] = await db.delete(games).where(eq(games.id, gameId)).returning();
  return row;
}

export async function restoreGame(db: Db, row: Game) {
  await db.insert(games).values(row).onConflictDoNothing();
}

export type GameWithDeck = Game & { deckName: string };

/** Games newest first, for one deck or all of them. */
export async function listGames(db: Db, opts: { deckId?: number; limit?: number } = {}): Promise<GameWithDeck[]> {
  const rows = await db
    .select({ g: games, deckName: decks.name })
    .from(games)
    .leftJoin(decks, eq(decks.id, games.deckId))
    .where(opts.deckId ? eq(games.deckId, opts.deckId) : undefined)
    .orderBy(desc(games.playedAt), desc(games.id))
    .limit(opts.limit ?? 500);
  return rows.map((r) => ({ ...r.g, deckName: r.deckName ?? "Deleted deck" }));
}

export type GameRecord = {
  played: number;
  wins: number;
  losses: number;
  draws: number;
  /** Wins ÷ games, or null with no games. */
  winRate: number | null;
  /** The win rate you'd expect by chance: the average of 1 ÷ pod size. */
  fairShare: number | null;
  /** The last five results, newest first. */
  recent: GameResult[];
};

export function recordOf(list: readonly Pick<Game, "result" | "players">[]): GameRecord {
  const played = list.length;
  const wins = list.filter((g) => g.result === "win").length;
  const draws = list.filter((g) => g.result === "draw").length;
  return {
    played,
    wins,
    losses: played - wins - draws,
    draws,
    winRate: played ? wins / played : null,
    fairShare: played ? list.reduce((n, g) => n + 1 / Math.max(2, g.players), 0) / played : null,
    recent: list.slice(0, 5).map((g) => g.result),
  };
}

export type DeckRecord = { deckId: number; name: string; record: GameRecord };

/** Each deck's record from games already read (newest first), most played first. */
export function recordsByDeck(all: readonly GameWithDeck[]): DeckRecord[] {
  const byDeck = new Map<number, GameWithDeck[]>();
  for (const g of all) byDeck.set(g.deckId, [...(byDeck.get(g.deckId) ?? []), g]);
  return [...byDeck.entries()]
    .map(([deckId, list]) => ({ deckId, name: list[0].deckName, record: recordOf(list) }))
    .sort((a, b) => b.record.played - a.record.played || a.name.localeCompare(b.name));
}

/** Each deck's record, most played first (decks with no games left out). */
export async function deckRecords(db: Db): Promise<DeckRecord[]> {
  return recordsByDeck(await listGames(db, { limit: 5000 }));
}

/** A deck's games in one line: how many, how many won, and the day of the last one (YYYY-MM-DD). */
export type PlayLine = { played: number; wins: number; lastPlayed: string };

/**
 * Every played deck's line, for the deck tiles and the Play page: one grouped read of `games`
 * (a few rows a deck), where deckRecords() reads every game.
 */
export async function playLines(db: Db): Promise<Map<number, PlayLine>> {
  const rows = await db
    .select({ deckId: games.deckId, played: count(), wins: sql<number>`coalesce(sum(${games.result} = 'win'), 0)`, lastPlayed: max(games.playedAt) })
    .from(games)
    .groupBy(games.deckId);
  return new Map(rows.map((r) => [r.deckId, { played: r.played, wins: Number(r.wins), lastPlayed: r.lastPlayed ?? "" }]));
}

/** The two halves of a deck's record line: "5 wins of 12" and "played 12 Dec 2026" ("" with no date). */
export function playParts(line: PlayLine, day: (iso: string) => string): [string, string] {
  const record = `${line.wins} ${line.wins === 1 ? "win" : "wins"} of ${line.played}`;
  return [record, line.lastPlayed ? `played ${day(line.lastPlayed)}` : ""];
}

/** "5 wins of 12 · played 12 Dec 2026". `day` formats the date (formatDate on the server). */
export function playWords(line: PlayLine, day: (iso: string) => string): string {
  return playParts(line, day).filter(Boolean).join(" · ");
}

/** Everything played, in one line: "12 games · 5 wins · 42%". Null with no games. */
export function playTotal(lines: Iterable<PlayLine>): string | null {
  let played = 0;
  let wins = 0;
  for (const l of lines) {
    played += l.played;
    wins += l.wins;
  }
  if (!played) return null;
  return `${played} ${played === 1 ? "game" : "games"} · ${wins} ${wins === 1 ? "win" : "wins"} · ${Math.round((wins / played) * 100)}%`;
}
