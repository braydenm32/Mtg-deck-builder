/**
 * A Commander life counter: each player's life (40 to start), poison counters, and the commander
 * damage each has taken from each other player's commander. A player is out at 0 life, 10 poison or
 * 21 damage from one commander. Commander damage is life loss too, so adding it lowers life as well.
 * Pure state changes, so the page can keep a game in the browser and these can be tested.
 */
import { NAME_MAX, type GameEnd, type OutCause } from "./pod";

export type LifePlayer = {
  name: string;
  life: number;
  poison: number;
  /** Damage taken from each player's commander, by their index. */
  commander: number[];
  /** Times their commander was cast from the command zone (each adds {2} to the next): commander tax. */
  casts?: number;
  /** The turn they went out on, kept while they're out (cleared if a correction brings them back). */
  outAt?: number;
};

/** Things one player holds at a time: who went first, the monarch, the initiative (a player's index). */
export type Holder = "first" | "monarch" | "initiative";

export type LifeGame = { players: LifePlayer[]; turn: number; startedAt: string } & Partial<Record<Holder, number>>;

export const START_LIFE = 40;
export const COMMANDER_LETHAL = 21;
export const POISON_LETHAL = 10;

/** What a tile is called until you say who it is. */
export const tileName = (i: number) => (i === 0 ? "You" : `Player ${i + 1}`);

/** Say who a player is (a blank name goes back to "Player 3"). Your own tile keeps "You". */
export function renamePlayer(g: LifeGame, i: number, name: string): LifeGame {
  if (i <= 0 || i >= g.players.length) return g;
  return { ...g, players: g.players.map((p, j) => (j === i ? { ...p, name: name.trim().slice(0, NAME_MAX) || tileName(i) } : p)) };
}

/** The other players you've named, tile by tile (a blank where a tile still says "Player 3"). */
export function namedPlayers(g: LifeGame): string[] {
  return g.players.slice(1).map((p, i) => (p.name === tileName(i + 1) ? "" : p.name));
}

export function newGame(count: number, names: string[] = [], now = new Date()): LifeGame {
  const n = Math.min(6, Math.max(2, Math.round(count)));
  return {
    players: Array.from({ length: n }, (_, i) => ({ name: names[i]?.trim() || tileName(i), life: START_LIFE, poison: 0, commander: Array(n).fill(0) })),
    turn: 1,
    startedAt: now.toISOString(),
  };
}

/** Note the turn a player goes out on, and forget it when a correction brings them back in. */
function settle(p: LifePlayer, turn: number): LifePlayer {
  const out = outCause(p) !== null;
  if (out && p.outAt === undefined) return { ...p, outAt: turn };
  if (!out && p.outAt !== undefined) {
    const back = { ...p };
    delete back.outAt;
    return back;
  }
  return p;
}

const update = (g: LifeGame, i: number, f: (p: LifePlayer) => LifePlayer): LifeGame => ({ ...g, players: g.players.map((p, j) => (j === i ? settle(f(p), g.turn) : p)) });

export const changeLife = (g: LifeGame, i: number, by: number) => update(g, i, (p) => ({ ...p, life: p.life + by }));

export const changePoison = (g: LifeGame, i: number, by: number) => update(g, i, (p) => ({ ...p, poison: Math.max(0, p.poison + by) }));

/** Damage to player `i` from player `from`'s commander; it comes off their life too. Never below 0. */
export function changeCommanderDamage(g: LifeGame, i: number, from: number, by: number): LifeGame {
  return update(g, i, (p) => {
    const was = p.commander[from] ?? 0;
    const now = Math.max(0, was + by);
    const commander = [...p.commander];
    commander[from] = now;
    return { ...p, commander, life: p.life - (now - was) };
  });
}

/** Commander casts for player `i` (never below 0); the tax is 2 a cast. */
export const changeCasts = (g: LifeGame, i: number, by: number) => update(g, i, (p) => ({ ...p, casts: Math.max(0, (p.casts ?? 0) + by) }));
export const commanderTax = (p: LifePlayer) => 2 * (p.casts ?? 0);

/** Give `what` to player `i`, or to nobody (undefined). */
export function setHolder(g: LifeGame, what: Holder, i: number | undefined): LifeGame {
  const next = { ...g };
  if (i === undefined || i < 0 || i >= g.players.length) delete next[what];
  else next[what] = i;
  return next;
}

/** A player at random to go first; `random` stands in for Math.random (tests). */
export const randomFirst = (g: LifeGame, random = Math.random) => setHolder(g, "first", Math.min(g.players.length - 1, Math.floor(random() * g.players.length)));

/**
 * Your seat (1 goes first), counted round the table from whoever went first, players in the order of
 * the tiles. Undefined until someone's been picked to go first.
 */
export function seatOf(g: LifeGame): number | undefined {
  if (g.first === undefined) return undefined;
  const n = g.players.length;
  return ((0 - g.first + n) % n) + 1;
}

/** What a player holds right now, for the marks on their tile. */
export function holdings(g: LifeGame, i: number): Holder[] {
  return (["first", "monarch", "initiative"] as const).filter((h) => g[h] === i);
}

export const nextTurn = (g: LifeGame, by = 1): LifeGame => ({ ...g, turn: Math.max(1, g.turn + by) });

/** What took a player out, or null while they're still in. */
export function outCause(p: LifePlayer): OutCause | null {
  if (p.life <= 0) return "life";
  if (p.poison >= POISON_LETHAL) return "poison";
  return p.commander.some((d) => d >= COMMANDER_LETHAL) ? "commander" : null;
}

const OUT_WORDS: Record<OutCause, string> = { life: "No life left", poison: "10 poison", commander: "21 commander damage" };

/** Why a player is out, or null while they're still in. */
export function outReason(p: LifePlayer): string | null {
  const cause = outCause(p);
  return cause && OUT_WORDS[cause];
}

/** "Win" when everyone else is out, "loss" when you are; undefined while it's open. */
export function suggestedResult(g: LifeGame): "win" | "loss" | undefined {
  if (outReason(g.players[0])) return "loss";
  return g.players.slice(1).every((p) => outReason(p)) ? "win" : undefined;
}

/** The note logged with the game: how you ended, and who took you out of it when someone did. */
export function gameNote(g: LifeGame): string {
  const you = g.players[0];
  const parts = [`Ended on ${you.life} life`];
  if (you.poison) parts.push(`${you.poison} poison`);
  const worst = you.commander.reduce((best, d, i) => (i !== 0 && d > (you.commander[best] ?? 0) ? i : best), -1);
  if (worst > 0 && you.commander[worst] > 0) parts.push(`${you.commander[worst]} commander damage from ${g.players[worst].name}`);
  const reason = outReason(you);
  return `${parts.join(", ")}.${reason ? ` Out to ${reason.toLowerCase()}.` : ""} (Life counter)`;
}

/** The most commander damage lines kept with a game. */
const DAMAGE_KEPT = 12;

/**
 * How the game stands, to keep with it in the log: each player's life and poison, the turn anyone
 * went out on and why, and the commander damage dealt (biggest first). `commanders` names the other
 * players' commanders by tile (index 0 is you and is ignored), blanks left out; `who` likewise names
 * the players themselves, when that was said as the game was logged rather than on the tiles.
 */
export function gameEnd(g: LifeGame, commanders: readonly (string | undefined)[] = [], who: readonly (string | undefined)[] = []): GameEnd {
  const players = g.players.map((p, i) => {
    const why = outCause(p);
    const commander = i > 0 ? commanders[i]?.trim() : undefined;
    return {
      name: ((i > 0 && who[i]?.trim()) || p.name).slice(0, 60),
      life: Math.round(p.life),
      ...(p.poison > 0 ? { poison: p.poison } : {}),
      ...(why ? { out: Math.max(1, p.outAt ?? g.turn), why } : {}),
      ...(commander ? { commander } : {}),
    };
  });
  const damage: [number, number, number][] = [];
  g.players.forEach((p, to) =>
    p.commander.forEach((d, from) => {
      if (d > 0 && from !== to && from < g.players.length) damage.push([to, from, d]);
    }),
  );
  damage.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1]);
  return { players, ...(damage.length ? { damage: damage.slice(0, DAMAGE_KEPT) } : {}) };
}
