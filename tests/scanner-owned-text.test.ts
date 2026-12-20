import { describe, expect, it } from "vitest";
import { jobSummary, ownedLine, ownedUndoneText, reviewHint, sameBox, settingsSummary } from "@/components/scanner/text";
import { ownedJob, type SessionEntry } from "@/components/scanner/types";

const decks = [{ id: 3, name: "Korvold" }];

describe("scanning cards you own: the setting", () => {
  it("is off unless chosen, and falls back to looking up when its deck is gone", () => {
    expect(ownedJob({ location: "Box A" }, decks)).toBeNull();
    expect(ownedJob({ mode: "add", owned: "move", location: "Box A" }, decks)).toBeNull();
    expect(ownedJob({ mode: "owned", location: "" }, decks)).toEqual({ kind: "look" });
    expect(ownedJob({ mode: "owned", owned: "move", location: " Box A " }, decks)).toEqual({ kind: "move", location: "Box A" });
    expect(ownedJob({ mode: "owned", owned: "deck:3", location: "" }, decks)).toEqual({ kind: "pull", deckId: 3, name: "Korvold" });
    expect(ownedJob({ mode: "owned", owned: "deck:9", location: "" }, decks)).toEqual({ kind: "look" });
  });

  it("says on the camera what each scan does", () => {
    expect(jobSummary({ kind: "look" })).toBe("Look up cards I own");
    expect(jobSummary({ kind: "move", location: "Box A" })).toBe("Move to Box A");
    expect(jobSummary({ kind: "move", location: "" })).toBe("Move to: pick a box");
    expect(settingsSummary({ condition: "NM", location: "Box A" }, { kind: "collection" }, { kind: "pull", deckId: 3, name: "Korvold" })).toBe("Pull into Korvold");
    // Adding is as it was.
    expect(settingsSummary({ condition: "NM", location: "Box A" })).toBe("NM · Box A");
  });
});

describe("scanning cards you own: what each scan says", () => {
  it("sums up a look-up on one line", () => {
    const answer = { owned: 3, free: 2, proxies: 0, printing: 1, places: [{ location: "Bulk 1", copies: 2 }, { location: "", copies: 1 }], decks: [{ id: 3, name: "Korvold" }], commanderOf: [] };
    expect(ownedLine({ kind: "look", answer })).toBe("3 copies (1 like this) · Bulk 1 ×2, no box · in Korvold");
    expect(ownedLine({ kind: "look", answer: { ...answer, owned: 0, places: [], decks: [] } })).toBe("You don't own it yet");
    expect(ownedLine({ kind: "look", answer: null })).toBe("No connection, so it couldn't be looked up");
  });

  it("says where a moved copy came from, and what a pull did", () => {
    const move = { kind: "move" as const, to: "Box A", from: "Bulk 1", destId: 5, exact: true, inDeck: false, already: false };
    expect(ownedLine(move)).toBe("Moved to Box A from Bulk 1");
    expect(ownedLine({ ...move, exact: false, inDeck: true })).toBe("Moved to Box A from Bulk 1 (another printing or finish; a deck still uses it)");
    expect(ownedLine({ ...move, from: null })).toBe("Moving to Box A");
    expect(ownedLine({ ...move, already: true })).toBe("Already in Box A");
    expect(ownedUndoneText("Ring", move)).toBe("Put Ring back in Bulk 1.");
    const pull = { kind: "pull" as const, deckId: 3, deck: "Korvold", cardId: 9, held: true, from: "Binder 2", idea: false };
    expect(ownedLine(pull)).toBe("Into Korvold, from Binder 2");
    expect(ownedLine({ ...pull, held: false, from: null, idea: true })).toBe("On Korvold's list (an idea holds no copies)");
    expect(ownedLine({ ...pull, held: false, from: null })).toBe("On Korvold's list, but every copy is in another deck");
    expect(ownedUndoneText("Ring", pull)).toBe("Took Ring out of Korvold.");
    expect(ownedUndoneText("Ring", { ...pull, cardId: null })).toBe("Took Ring off this list. It stays in Korvold.");
    expect(reviewHint({ scan: { status: "matched" } as never, replaces: { owned: move } as SessionEntry })).toContain("undone");
  });
});

describe("choosing the box", () => {
  it("uses a box you have when the name differs only in capitals or spaces", () => {
    expect(sameBox(" binder  2 ", ["Binder 2", "Bulk"])).toBe("Binder 2");
    expect(sameBox("Binder 3", ["Binder 2"])).toBe("Binder 3");
    expect(sameBox("   ", ["Binder 2"])).toBe("");
  });
});
