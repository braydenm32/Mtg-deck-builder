import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeDeck } from "@/lib/deck/analyze";
import { howItPlays, listWords, PLAYS_FROM } from "@/lib/deck/plays";
import { deckSynergy } from "@/lib/deck/synergy";
import type { DeckCardInput, DeckEntry } from "@/lib/deck/types";

type Fixture = { decks: Record<string, { commander: string[]; cards: [string, number][] }>; cards: Record<string, DeckCardInput> };
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "synergy-decks.json"), "utf8")) as Fixture;
const deck = (key: string): DeckEntry[] => {
  const d = FIX.decks[key];
  return [
    ...d.commander.map((n) => ({ card: FIX.cards[n], quantity: 1, board: "commander" as const })),
    ...d.cards.filter(([n]) => FIX.cards[n]).map(([n, q]) => ({ card: FIX.cards[n], quantity: q, board: "main" as const })),
  ];
};
const write = (entries: DeckEntry[], combos: Parameters<typeof howItPlays>[1]["combos"] = []) => {
  const { stats } = analyzeDeck(entries, { combos });
  return howItPlays(entries, { stats, combos, mechanics: deckSynergy(entries, { combos }).mechanics });
};

describe("how this deck plays", () => {
  it("says nothing until most of the deck is there", () => {
    const some = deck("krenko")
      .slice(0, PLAYS_FROM - 5)
      .map((e) => ({ ...e, quantity: 1 }));
    expect(write(some)).toBeNull();
  });

  it("writes the plan from the deck's main mechanics and its commander", () => {
    const how = write(deck("krenko"))!;
    expect(how.plan[0]).toMatch(/^Built around (Goblins|tokens)/);
    expect(how.plan.join(" ")).toContain("Krenko is at the centre of it");
    expect(how.plan.at(-1)).toMatch(/^Key cards: .+ and .+\.$/);
    // Every part has something to say, in a few lines.
    for (const part of [how.plan, how.wins, how.keep, how.weak]) {
      expect(part.length).toBeGreaterThan(0);
      expect(part.length).toBeLessThanOrEqual(4);
    }
  });

  it("leads how it wins with the deck's combos", () => {
    const entries = deck("krenko");
    const how = write(entries, [{ cards: ["Krenko, Mob Boss", "Skirk Prospector"], result: "Infinite mana." }])!;
    expect(how.wins[0]).toBe("A combo: Krenko, Mob Boss + Skirk Prospector (infinite mana).");
    // A helper combo with no payoff of its own isn't a way to win.
    const helper = write(entries, [{ cards: ["Krenko, Mob Boss", "Skirk Prospector"], result: "Infinite storm count", relevant: false }])!;
    expect(helper.wins.join(" ")).not.toContain("A combo");
  });

  it("gives the opening hand its lands, with the odds from the deck's own land count", () => {
    const entries = deck("krenko");
    const { stats } = analyzeDeck(entries);
    const how = write(entries)!;
    const range = stats.averageManaValue > 3.5 ? [3, 4] : [2, 3, 4];
    const odds = Math.round(range.reduce((n, k) => n + stats.openingHandLands[k], 0) * 100);
    expect(how.keep[0]).toBe(`${range.length === 2 ? "Three or four" : "Two to four"} lands. About ${odds}% of opening hands have that.`);
    expect(how.keep.join(" ")).toMatch(/Krenko costs four: aim to cast it on turn four/);
  });

  it("names the jobs the deck is short on as its weak points", () => {
    const entries = deck("krenko");
    const { stats } = analyzeDeck(entries);
    const thin = { ...stats, roles: { ...stats.roles, removal: 2, wipe: 0, draw: 3 } };
    const how = howItPlays(entries, { stats: thin, mechanics: [] })!;
    expect(how.plan[0]).toMatch(/^No one theme stands out/);
    expect(how.weak).toContain("Light on removal (2): one problem card can hold it up.");
    expect(how.weak).toContain("No board wipes: it's hard to come back once someone gets ahead.");
    expect(how.weak).toContain("Card draw is thin (3): it can run out of cards in a long game.");
  });

  it("joins names the way a sentence does", () => {
    expect(listWords([])).toBe("");
    expect(listWords(["A"])).toBe("A");
    expect(listWords(["A", "B"])).toBe("A and B");
    expect(listWords(["A", "B", "C"])).toBe("A, B and C");
  });
});
