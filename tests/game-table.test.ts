import { describe, expect, it } from "vitest";
import { cleanPod, logGameSchema, recordsByDeck, type GameWithDeck } from "@/lib/deck/games";
import { changeCommanderDamage, changeLife, changePoison, gameEnd, newGame, nextTurn } from "@/lib/deck/life";
import { gameSummary, tableStats, winsOf } from "@/lib/deck/table";

/** A four-player game: Player 3 dies to your commander on turn 5, Player 2 to poison on turn 7, you win on turn 9. */
function played() {
  let g = newGame(4);
  for (let t = 1; t < 5; t++) g = nextTurn(g);
  g = changeCommanderDamage(g, 2, 0, 21);
  g = nextTurn(nextTurn(g));
  g = changePoison(g, 1, 10);
  g = changeCommanderDamage(g, 0, 3, 8);
  g = nextTurn(nextTurn(g));
  return g;
}

describe("when players go out", () => {
  it("notes the turn, and forgets it when a slip is corrected", () => {
    let g = nextTurn(nextTurn(newGame(3)));
    g = changeLife(g, 1, -40);
    expect(g.players[1].outAt).toBe(3);
    // Still out two turns later: the turn they went out on stays.
    g = changeLife(nextTurn(nextTurn(g)), 1, -2);
    expect(g.players[1].outAt).toBe(3);
    // A mistap put right: they're back in, with no turn kept.
    g = changeLife(g, 1, 45);
    expect(g.players[1].outAt).toBeUndefined();
    expect("outAt" in g.players[1]).toBe(false);
  });

  it("keeps how the game ended: life, who went out when and why, and commander damage", () => {
    const end = gameEnd(played(), [undefined, "Atraxa, Praetors' Voice", "", "Krenko, Mob Boss"]);
    expect(end.players).toEqual([
      { name: "You", life: 32 },
      { name: "Player 2", life: 40, poison: 10, out: 7, why: "poison", commander: "Atraxa, Praetors' Voice" },
      { name: "Player 3", life: 19, out: 5, why: "commander" },
      { name: "Player 4", life: 40, commander: "Krenko, Mob Boss" },
    ]);
    // [to, from, amount], biggest first.
    expect(end.damage).toEqual([
      [2, 0, 21],
      [0, 3, 8],
    ]);
  });
});

describe("after-game summary", () => {
  const end = gameEnd(played(), [undefined, "Atraxa, Praetors' Voice", "", "Krenko, Mob Boss"]);

  it("says who won, where everyone finished and the commander damage dealt", () => {
    const s = gameSummary({ result: "win", turns: 9, players: 4, pod: { end } })!;
    expect(s.headline).toBe("You won on turn 9");
    // The winner, anyone else still in, then who went out (last out first).
    expect(s.rows.map((r) => [r.name, r.line])).toEqual([
      ["You", "32 life"],
      ["Player 4", "40 life"],
      ["Player 2", "Out on turn 7: poison"],
      ["Player 3", "Out on turn 5: commander damage from your commander"],
    ]);
    expect(s.rows[0].winner).toBe(true);
    expect(s.rows[1]).toMatchObject({ winner: false, out: false, commander: "Krenko, Mob Boss" });
    expect(s.damage).toEqual(["Your commander dealt 21 to Player 3", "Krenko dealt 8 to you"]);
  });

  it("names the winner of a game you lost only when one player was left", () => {
    let g = played();
    g = changeLife(g, 0, -32);
    const lost = gameSummary({ result: "loss", turns: 9, players: 4, pod: { end: gameEnd(g) } })!;
    expect(lost.headline).toBe("Player 4 won on turn 9");
    expect(lost.rows[0]).toMatchObject({ name: "Player 4", winner: true });
    expect(lost.rows.at(-1)).toMatchObject({ name: "Player 3", out: true });
    // Two players still in when you went out: nobody is named.
    const early = changeLife(newGame(3), 0, -40);
    expect(gameSummary({ result: "loss", turns: null, players: 3, pod: { end: gameEnd(early) } })!.headline).toBe("You lost");
    expect(gameSummary({ result: "draw", turns: 12, players: 4, pod: { end } })!.headline).toBe("A draw on turn 12");
  });

  it("has nothing for a game logged by hand", () => {
    expect(gameSummary({ result: "win", turns: 7, players: 4, pod: { seat: 2 } })).toBeNull();
    expect(gameSummary({ result: "win", turns: 7, players: 4, pod: null })).toBeNull();
  });
});

describe("what the log keeps of the table", () => {
  const end = gameEnd(played());

  it("keeps the ending with the pod, when it covers every player", () => {
    expect(cleanPod({ seat: 2, end }, 4)).toEqual({ seat: 2, end });
    // An ending for a different number of players isn't this game's.
    expect(cleanPod({ seat: 2, end }, 3)).toEqual({ seat: 2 });
    expect(cleanPod({ end }, 4)).toEqual({ end });
  });

  it("logs the game even when the ending doesn't fit", () => {
    const body = { playedAt: "2026-12-30", result: "win", players: 4, turns: 9, notes: "", pod: { seat: 1, end: { players: "nope" } } };
    const parsed = logGameSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.pod).toEqual({ seat: 1 });
    // A long game of big numbers still fits.
    const big = { ...body, pod: { end: { players: [{ name: "You", life: 1_000_000 }, { name: "Player 2", life: -250, out: 44, why: "life" }] } } };
    expect(logGameSchema.safeParse(big).data?.pod?.end?.players[0].life).toBe(1_000_000);
  });
});

describe("by seat and by opponent", () => {
  const g = (result: "win" | "loss" | "draw", seat?: number, opponents?: string[]) => ({ result, players: 4, turns: null, pod: seat || opponents ? { seat, opponents } : null });

  it("counts your games and wins from each seat and against each commander", () => {
    const stats = tableStats([
      g("win", 1, ["Atraxa, Praetors' Voice", "Krenko, Mob Boss"]),
      g("loss", 1, ["atraxa, praetors' voice"]),
      g("win", 3, ["Krenko, Mob Boss", "Krenko, Mob Boss"]),
      g("draw", undefined, ["Meren of Clan Nel Toth"]),
      g("loss"),
    ]);
    expect(stats.seats).toEqual([
      { seat: 1, played: 2, wins: 1 },
      { seat: 3, played: 1, wins: 1 },
    ]);
    // Most met first; the same commander twice at one table is one game; spelling's case doesn't split it.
    expect(stats.opponents).toEqual([
      { name: "Krenko, Mob Boss", played: 2, wins: 2 },
      { name: "Atraxa, Praetors' Voice", played: 2, wins: 1 },
      { name: "Meren of Clan Nel Toth", played: 1, wins: 0 },
    ]);
    expect(winsOf(stats.seats[0])).toBe("1 win of 2");
    expect(tableStats([g("win")])).toEqual({ seats: [], opponents: [] });
  });

  it("adds up each deck's record from games already read", () => {
    const row = (deckId: number, deckName: string, result: "win" | "loss") => ({ deckId, deckName, result, players: 4 }) as GameWithDeck;
    const records = recordsByDeck([row(2, "Toski", "win"), row(1, "Krenko", "loss"), row(2, "Toski", "loss"), row(2, "Toski", "win")]);
    expect(records.map((r) => [r.name, r.record.played, r.record.wins])).toEqual([
      ["Toski", 3, 2],
      ["Krenko", 1, 0],
    ]);
  });
});
