import { desc, eq, isNotNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { games } from "@/db/schema";
import { NotFoundError } from "@/lib/errors";
import type { Game } from "./games";
import { NAME_MAX, type Pod } from "./pod";

/*
 * Friends at the table: the people you've named in a game's pod (games.pod.who), each with the
 * commanders they've played and your record with them across the table. There's no table of friends:
 * a friend is a name in your games, so one shows up when you first name them and goes when their
 * last game does. Names match whatever the capitals ("sam" and "Sam" are one person); the newest
 * spelling is the one shown.
 */

type PlayedGame = Pick<Game, "result" | "playedAt" | "pod">;

export type FriendCommander = { name: string; played: number; wins: number };

export type Friend = {
  name: string;
  /** Games with them at the table, and how you did in those. */
  played: number;
  wins: number;
  losses: number;
  draws: number;
  /** The day of the latest game together (YYYY-MM-DD). */
  last: string;
  /** What they've played, most often first; `wins` are yours against it in their hands. */
  commanders: FriendCommander[];
};

export const friendKey = (name: string) => name.trim().toLowerCase();

/** The friends in one game: name and what they played (when noted), one entry a person. */
function seated(pod: Pod | null | undefined): Map<string, { name: string; commander: string }> {
  const out = new Map<string, { name: string; commander: string }>();
  (pod?.who ?? []).forEach((raw, i) => {
    const name = raw.trim();
    if (name && !out.has(friendKey(name))) out.set(friendKey(name), { name, commander: (pod?.opponents?.[i] ?? "").trim() });
  });
  return out;
}

/** Everyone you've named, the ones you've played most first. Pure. */
export function friendsOf(all: readonly PlayedGame[]): Friend[] {
  type Tally = Omit<Friend, "commanders"> & { commanders: Map<string, FriendCommander> };
  const friends = new Map<string, Tally>();
  for (const g of all) {
    for (const [key, { name, commander }] of seated(g.pod)) {
      const f = friends.get(key) ?? { name, played: 0, wins: 0, losses: 0, draws: 0, last: "", commanders: new Map<string, FriendCommander>() };
      f.played++;
      if (g.result === "win") f.wins++;
      else if (g.result === "loss") f.losses++;
      else f.draws++;
      // The newest game's spelling is the one shown.
      if (g.playedAt >= f.last) {
        f.last = g.playedAt;
        f.name = name;
      }
      if (commander) {
        const c = f.commanders.get(commander.toLowerCase()) ?? { name: commander, played: 0, wins: 0 };
        f.commanders.set(commander.toLowerCase(), { ...c, played: c.played + 1, wins: c.wins + (g.result === "win" ? 1 : 0) });
      }
      friends.set(key, f);
    }
  }
  return [...friends.values()]
    .map((f) => ({ ...f, commanders: [...f.commanders.values()].sort((a, b) => b.played - a.played || a.name.localeCompare(b.name)) }))
    .sort((a, b) => b.played - a.played || b.last.localeCompare(a.last) || a.name.localeCompare(b.name));
}

/** The games a friend was in. Pure. */
export function gamesWith<G extends PlayedGame>(all: readonly G[], name: string): G[] {
  const key = friendKey(name);
  return all.filter((g) => seated(g.pod).has(key));
}

/** "6 games · you won 2", for a friend's row. */
export function friendLine(f: Pick<Friend, "played" | "wins">): string {
  return `${f.played} game${f.played === 1 ? "" : "s"} · you won ${f.wins}`;
}

/**
 * A pod with one friend's name changed, or undefined when they aren't in it. The name on their tile
 * in the after-game summary changes with it. Pure.
 */
export function renameInPod(pod: Pod | null | undefined, from: string, to: string): Pod | undefined {
  const key = friendKey(from);
  if (!pod?.who?.some((w) => friendKey(w) === key)) return undefined;
  const next = to.trim().slice(0, NAME_MAX);
  const swap = (name: string) => (friendKey(name) === key ? next : name);
  return {
    ...pod,
    who: pod.who.map(swap),
    ...(pod.end ? { end: { ...pod.end, players: pod.end.players.map((p, i) => (i > 0 ? { ...p, name: swap(p.name) } : p)) } } : {}),
  };
}

/** Games looked through for names: more than anyone's log holds. */
const ALL = 5000;

/**
 * Change a friend's name in every game they're in (fixing a typo, or putting two spellings
 * together). One batch. Throws NotFoundError when no game names them. Returns the games changed.
 */
export async function renameFriend(db: Db, from: string, to: string): Promise<number> {
  const rows = await db.select({ id: games.id, pod: games.pod }).from(games).where(isNotNull(games.pod)).limit(ALL);
  const changed = rows.flatMap((r) => {
    const pod = renameInPod(r.pod, from, to);
    return pod ? [{ id: r.id, pod }] : [];
  });
  if (!changed.length) throw new NotFoundError("No game has that name in it any more");
  const updates = changed.map((c) => db.update(games).set({ pod: c.pod }).where(eq(games.id, c.id)));
  await db.batch(updates as [(typeof updates)[number], ...typeof updates]);
  return changed.length;
}

/** Names offered when you say who was at the table: the people in your latest games, newest first. */
export async function knownFriends(db: Db, limit = 24): Promise<string[]> {
  const rows = await db.select({ pod: games.pod }).from(games).where(isNotNull(games.pod)).orderBy(desc(games.playedAt), desc(games.id)).limit(200);
  const names = new Map<string, string>();
  for (const r of rows) for (const [key, { name }] of seated(r.pod)) if (!names.has(key)) names.set(key, name);
  return [...names.values()].slice(0, limit);
}
