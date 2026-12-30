/**
 * What a game's table says once it's in the log: the after-game summary (who won, on which turn, who
 * went out when, the commander damage that was dealt) and, over many games, how you do from each seat
 * and against each commander. Pure, over what the game log keeps (games.pod): the life counter and
 * the game log both draw from it, with or without a signal.
 */
import { tablePairs, type GameEnd, type OutCause, type Pod } from "./pod";

/** "Sam (Krenko, Mob Boss), Atraxa, Praetors' Voice, Alex": the others at the table, for a game's row. Empty when nobody was noted. */
export function against(pod: Pod | null | undefined): string {
  return tablePairs(pod)
    .map((p) => (p.who && p.commander ? `${p.who} (${p.commander})` : p.who || p.commander))
    .join(", ");
}

type Logged = { result: "win" | "loss" | "draw"; turns?: number | null; players: number; pod?: Pod | null };

export type SummaryRow = {
  name: string;
  /** Their commander, when it was noted. */
  commander?: string;
  /** "31 life", "Out on turn 6: commander damage from Player 3". */
  line: string;
  out: boolean;
  winner: boolean;
};

export type GameSummary = {
  /** "You won on turn 9", "Player 3 won on turn 9", "You lost on turn 9", "A draw on turn 9". */
  headline: string;
  /** Where everyone finished: the winner, anyone else still in, then who went out, last out first. */
  rows: SummaryRow[];
  /** "Your commander dealt 21 to Player 2", biggest first. */
  damage: string[];
};

const WHY: Record<OutCause, string> = { life: "no life left", poison: "poison", commander: "commander damage" };
/** Commander damage lines shown. */
const DAMAGE_SHOWN = 4;

const shortName = (name: string) => name.split(" // ")[0].split(",")[0];

/** The player who won, by number (0 is you), when the result and who was left standing say. */
function winnerOf(result: Logged["result"], end: GameEnd): number | undefined {
  if (result === "win") return 0;
  if (result === "draw") return undefined;
  const standing = end.players.map((p, i) => ({ p, i })).filter(({ p, i }) => i !== 0 && p.out === undefined);
  return standing.length === 1 ? standing[0].i : undefined;
}

/** The after-game summary for a game the life counter counted, or null for one logged by hand. */
export function gameSummary(g: Logged): GameSummary | null {
  const end = g.pod?.end;
  if (!end || end.players.length < 2) return null;
  const turn = g.turns ? ` on turn ${g.turns}` : "";
  const winner = winnerOf(g.result, end);
  const name = (i: number) => (i === 0 ? "You" : end.players[i]?.name || `Player ${i + 1}`);
  const headline = g.result === "draw" ? `A draw${turn}` : winner === 0 ? `You won${turn}` : winner !== undefined ? `${name(winner)} won${turn}` : `You lost${turn}`;

  const rows = end.players
    .map((p, i) => {
      const killer = p.why === "commander" ? end.damage?.find(([to, , n]) => to === i && n >= 21)?.[1] : undefined;
      const from = killer === undefined ? "" : killer === 0 ? " from your commander" : ` from ${name(killer)}`;
      const line = p.out !== undefined ? `Out on turn ${p.out}: ${WHY[p.why ?? "life"]}${from}` : [`${p.life} life`, p.poison ? `${p.poison} poison` : ""].filter(Boolean).join(", ");
      return { i, at: p.out, life: p.life, row: { name: name(i), ...(p.commander ? { commander: p.commander } : {}), line, out: p.out !== undefined, winner: i === winner } };
    })
    .sort((a, b) => Number(b.row.winner) - Number(a.row.winner) || Number(a.row.out) - Number(b.row.out) || (b.at ?? 0) - (a.at ?? 0) || b.life - a.life || a.i - b.i)
    .map((x) => x.row);

  /** "Atraxa" when their commander was named, else "Player 2's commander". */
  const dealer = (i: number) => (i === 0 ? "Your commander" : end.players[i]?.commander ? shortName(end.players[i].commander!) : `${name(i)}’s commander`);
  const damage = (end.damage ?? []).slice(0, DAMAGE_SHOWN).map(([to, from, n]) => `${dealer(from)} dealt ${n} to ${to === 0 ? "you" : name(to)}`);
  return { headline, rows, damage };
}

export type SeatStat = { seat: number; played: number; wins: number };
/** A commander you've sat across from: the games it was in, and how many of those you won. */
export type OpponentStat = { name: string; played: number; wins: number };

export type TableStats = {
  /** Each seat you've played from (1 went first), in order. */
  seats: SeatStat[];
  /** Most met first. */
  opponents: OpponentStat[];
};

/** How you do from each seat and against each commander, over the games where it was noted. */
export function tableStats(games: readonly Logged[]): TableStats {
  const seats = new Map<number, SeatStat>();
  const opponents = new Map<string, OpponentStat>();
  for (const g of games) {
    const won = g.result === "win" ? 1 : 0;
    const seat = g.pod?.seat;
    if (seat) {
      const s = seats.get(seat) ?? { seat, played: 0, wins: 0 };
      seats.set(seat, { ...s, played: s.played + 1, wins: s.wins + won });
    }
    // The same commander twice at one table (two players on it) is still one game against it.
    const names = new Map((g.pod?.opponents ?? []).map((o) => [o.trim().toLowerCase(), o.trim()] as const).filter(([k]) => k));
    for (const [key, shown] of names) {
      const o = opponents.get(key) ?? { name: shown, played: 0, wins: 0 };
      opponents.set(key, { ...o, played: o.played + 1, wins: o.wins + won });
    }
  }
  return {
    seats: [...seats.values()].sort((a, b) => a.seat - b.seat),
    opponents: [...opponents.values()].sort((a, b) => b.played - a.played || b.wins - a.wins || a.name.localeCompare(b.name)),
  };
}

/** "2 wins of 5". */
export const winsOf = (s: { played: number; wins: number }) => `${s.wins} ${s.wins === 1 ? "win" : "wins"} of ${s.played}`;
