import { describe, expect, it } from "vitest";
import { deckEntries, isCompanionRow } from "@/lib/deck/entries";
import { validateDeck } from "@/lib/deck/validate";
import { card } from "./deck-fixtures";

const row = (name: string, board: string, extra: { reason?: string; tags?: string[] } = {}) => ({ ...card(name), board, quantity: 1, reason: extra.reason ?? "", tags: extra.tags ?? [] });
const deck = (companion: ReturnType<typeof row>) => ({
  commanders: [card("Atraxa, Praetors' Voice")],
  cards: [row("Sol Ring", "main"), row("Ravenous Chupacabra", "main"), companion, row("Grizzly Bears", "maybe")],
});

describe("the companion", () => {
  it("is the imported list's companion, or a maybeboard card you tagged Companion", () => {
    expect(isCompanionRow({ board: "maybe", reason: "Companion (imported)", tags: [] })).toBe(true);
    expect(isCompanionRow({ board: "maybe", reason: "Added by you", tags: ["companion"] })).toBe(true);
    expect(isCompanionRow({ board: "maybe", reason: "Added by you", tags: [] })).toBe(false);
    expect(isCompanionRow({ board: "main", reason: "Companion (imported)", tags: [] })).toBe(false);
  });

  it("has its condition checked, where it used to sit unchecked on the maybeboard", () => {
    const entries = deckEntries(deck(row("Lurrus of the Dream-Den", "maybe", { reason: "Companion (imported)" })) as never);
    expect(entries.map((e) => [e.card.name, e.board])).toEqual([
      ["Atraxa, Praetors' Voice", "commander"],
      ["Sol Ring", "main"],
      ["Ravenous Chupacabra", "main"],
      ["Lurrus of the Dream-Den", "companion"],
    ]);
    const issue = validateDeck(entries).issues.find((i) => i.code === "companion-restriction");
    // Lurrus allows no permanent over mana value 2 in the starting deck, the commander included.
    expect(issue?.cards.sort()).toEqual(["Atraxa, Praetors' Voice", "Ravenous Chupacabra"]);
    // The rest of the maybeboard still only comes along when asked for.
    expect(deckEntries(deck(row("Lurrus of the Dream-Den", "maybe", { tags: ["Companion"] })) as never, { maybe: true }).map((e) => e.board)).toEqual([
      "commander",
      "main",
      "main",
      "companion",
      "maybe",
    ]);
  });
});
