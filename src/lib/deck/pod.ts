/**
 * What's noted about a game's table, kept with the game in the log (games.pod). Types and two small
 * pure helpers, so the schema, the life counter and the pages can all use them.
 */

/** Why a player went out: no life left, ten poison counters, or 21 damage from one commander. */
export type OutCause = "life" | "poison" | "commander";

/** How one player finished. `out` is the turn they went out on; without it they were still in. */
export type PlayerEnd = { name: string; life: number; poison?: number; out?: number; why?: OutCause; commander?: string };

/**
 * How a game counted on the life counter ended: every player in the order of the tiles (you first),
 * and the commander damage dealt, as [to, from, amount] by player number (0 is you), biggest first.
 */
export type GameEnd = { players: PlayerEnd[]; damage?: [number, number, number][] };

/**
 * Who was at the table: your seat (1 went first), the other players' commanders by name, who those
 * players were, and how it ended. `who` lines up with `opponents` place for place, so either can
 * hold a blank where only the other was noted ("Sam, playing something I didn't catch").
 */
export type Pod = { seat?: number; opponents?: string[]; who?: string[]; end?: GameEnd };

/** The longest a friend's name is kept. */
export const NAME_MAX = 40;

/**
 * The other players as pairs, blanks dropped: a place stays when either its commander or its
 * player was noted. Pure, and shared by the form (what to send) and the server (what to keep).
 */
export function tablePairs(pod: Pick<Pod, "opponents" | "who"> | null | undefined, others = 7): { commander: string; who: string }[] {
  const n = Math.max(pod?.opponents?.length ?? 0, pod?.who?.length ?? 0);
  return Array.from({ length: n }, (_, i) => ({ commander: (pod?.opponents?.[i] ?? "").trim(), who: (pod?.who?.[i] ?? "").trim().slice(0, NAME_MAX) }))
    .filter((p) => p.commander || p.who)
    .slice(0, Math.max(0, others));
}

/** Pairs back as the two lists a pod keeps; a list with nothing in it is left out. */
export function pairsToPod(pairs: readonly { commander: string; who: string }[]): Pick<Pod, "opponents" | "who"> {
  return {
    ...(pairs.some((p) => p.commander) ? { opponents: pairs.map((p) => p.commander) } : {}),
    ...(pairs.some((p) => p.who) ? { who: pairs.map((p) => p.who) } : {}),
  };
}
