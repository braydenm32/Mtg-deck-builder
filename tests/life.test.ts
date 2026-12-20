import { describe, expect, it } from "vitest";
import { changeCommanderDamage, changeLife, changePoison, gameNote, newGame, nextTurn, outReason, suggestedResult } from "@/lib/deck/life";

describe("life counter", () => {
  it("starts everyone on 40 and names you first", () => {
    const g = newGame(4, ["", "Sam"]);
    expect(g.players.map((p) => p.name)).toEqual(["You", "Sam", "Player 3", "Player 4"]);
    expect(g.players.every((p) => p.life === 40 && p.commander.length === 4)).toBe(true);
    expect(newGame(9).players).toHaveLength(6);
  });

  it("takes commander damage off life too, and 21 from one commander is out", () => {
    let g = newGame(3);
    g = changeCommanderDamage(g, 0, 1, 20);
    expect(g.players[0]).toMatchObject({ life: 20, commander: [0, 20, 0] });
    expect(outReason(g.players[0])).toBeNull();
    g = changeCommanderDamage(g, 0, 1, 1);
    expect(outReason(g.players[0])).toBe("21 commander damage");
    g = changeCommanderDamage(g, 0, 1, -30);
    expect(g.players[0]).toMatchObject({ life: 40, commander: [0, 0, 0] });
  });

  it("knows when you've won or lost, and writes the note", () => {
    let g = newGame(3);
    g = changeLife(g, 1, -40);
    expect(suggestedResult(g)).toBeUndefined();
    g = changePoison(g, 2, 10);
    expect(suggestedResult(g)).toBe("win");
    g = nextTurn(nextTurn(g));
    expect(g.turn).toBe(3);
    g = changeCommanderDamage(changeLife(g, 0, -5), 0, 2, 6);
    expect(gameNote(g)).toBe("Ended on 29 life, 6 commander damage from Player 3. (Life counter)");
    g = changeLife(g, 0, -29);
    expect(suggestedResult(g)).toBe("loss");
    expect(gameNote(g)).toContain("Out to no life left.");
  });
});

describe("life counter extras", () => {
  it("picks who goes first and counts your seat from them", async () => {
    const { randomFirst, seatOf, setHolder, holdings } = await import("@/lib/deck/life");
    let g = newGame(4);
    expect(seatOf(g)).toBeUndefined();
    g = randomFirst(g, () => 0.6); // player 3 of 4
    expect(g.first).toBe(2);
    // Round the table from player 3: 3, 4, you, 2: you're third.
    expect(seatOf(g)).toBe(3);
    expect(seatOf(setHolder(g, "first", 0))).toBe(1);
    expect(seatOf(setHolder(g, "first", 1))).toBe(4);
    expect(randomFirst(g, () => 0.9999).first).toBe(3);
    expect(holdings(g, 2)).toEqual(["first"]);
  });

  it("passes the monarch and the initiative, one holder each", async () => {
    const { setHolder, holdings } = await import("@/lib/deck/life");
    let g = setHolder(newGame(3), "monarch", 1);
    g = setHolder(g, "initiative", 1);
    expect(holdings(g, 1)).toEqual(["monarch", "initiative"]);
    g = setHolder(g, "monarch", 2);
    expect(holdings(g, 1)).toEqual(["initiative"]);
    expect(holdings(g, 2)).toEqual(["monarch"]);
    g = setHolder(g, "initiative", undefined);
    expect("initiative" in g).toBe(false);
    expect(setHolder(g, "monarch", 9).monarch).toBeUndefined();
  });

  it("adds 2 commander tax a cast, never below 0, and a game saved before taxes still reads", async () => {
    const { changeCasts, commanderTax } = await import("@/lib/deck/life");
    let g = newGame(2);
    expect(commanderTax(g.players[0])).toBe(0);
    g = changeCasts(changeCasts(g, 0, 1), 0, 1);
    expect(commanderTax(g.players[0])).toBe(4);
    g = changeCasts(g, 1, -1);
    expect(commanderTax(g.players[1])).toBe(0);
    const old = { name: "You", life: 40, poison: 0, commander: [0, 0] };
    expect(commanderTax(old)).toBe(0);
  });
});
