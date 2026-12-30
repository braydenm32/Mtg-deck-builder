/**
 * What's noted about a game's table, kept with the game in the log (games.pod). Types only, so the
 * schema, the life counter and the pages can all name them.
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

/** Who was at the table: your seat (1 went first), the other players' commanders by name, and how it ended. */
export type Pod = { seat?: number; opponents?: string[]; end?: GameEnd };
