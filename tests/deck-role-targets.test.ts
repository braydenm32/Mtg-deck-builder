import { describe, expect, it } from "vitest";
import { analyzeDeck } from "@/lib/deck/analyze";
import { finishAnalysis } from "@/lib/deck/analysis";
import { deckStats } from "@/lib/deck/stats";
import { deck } from "./deck-fixtures";

// Golgari, 6 removal, 3 ramp, 36 Forests and Swamps in a 100-card deck.
const LIST = deck(
  ["Vraska, Golgari Queen"],
  ["Swords to Plowshares", "Infernal Grasp", "Go for the Throat", "Dismember", "Beast Within", "Assassin's Trophy", "Cultivate", "Farseek", "Rampant Growth", "Grizzly Bears"],
  { basics: ["Forest", "Swamp"] },
);

describe("the deck's own role targets", () => {
  it("are what the Health list checks, in place of the usual template", () => {
    const usual = deckStats(LIST).checklist.find((l) => l.role === "removal")!;
    expect(usual).toMatchObject({ count: 6, target: 8, min: 6, status: "ok" });
    expect(usual.own).toBeUndefined();
    const mine = deckStats(LIST, { targets: { removal: 10, ramp: 3 } }).checklist;
    expect(mine.find((l) => l.role === "removal")).toMatchObject({ count: 6, target: 10, min: 8, status: "low", own: true });
    // Ramp at 3 of the 3 you aim for is fine, where the template would want 10.
    expect(mine.find((l) => l.role === "ramp")).toMatchObject({ count: 3, target: 3, status: "ok", own: true });
  });

  it("set the land count the advice measures against", () => {
    const s = deckStats(LIST, { targets: { lands: 40 } });
    expect(s.landAdvice).toMatchObject({ recommended: 40, own: true });
    expect(s.landAdvice.summary).toMatch(/you aim for 40/);
  });

  it("change the To do list's words and numbers", () => {
    const mine = analyzeDeck(LIST, { targets: { removal: 10 }, targetBracket: null });
    expect(mine.advice.find((a) => a.kind === "roles" && /Removal/.test(a.message))?.message).toBe("Removal: 6. You aim for 10; add 4.");
    const usual = analyzeDeck(LIST, { targetBracket: null });
    expect(usual.advice.some((a) => a.kind === "roles" && /Removal/.test(a.message))).toBe(false);
  });

  it("come from the deck's settings on the Overview", () => {
    const v = {
      deck: { settings: { targets: { removal: 10 } } },
      commanders: [],
      cards: [],
    };
    // The deck's own entries go through deckEntries; an empty deck still shows the targets it aims for.
    const a = finishAnalysis(v as never, { source: "builtin", combos: [], near: [] });
    expect(a.stats.checklist.find((l) => l.role === "removal")).toMatchObject({ target: 10, own: true });
  });
});
