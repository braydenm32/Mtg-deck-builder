import { describe, expect, it } from "vitest";
import { BRACKETS, comboFinishers, comboTurn, estimateBracket, FAST_MANA_GAME_CHANGERS, isExtraTurn, isFastManaGameChanger, isMassLandDenial } from "@/lib/deck/bracket";
import { findCombos, isTwoCardCombo, KNOWN_TWO_CARD_COMBOS, nearCombos } from "@/lib/deck/combos";
import { card, deck } from "./deck-fixtures";
import { comboWarnings, inputsFor } from "@/lib/deck/analysis";

const B = ["Plains", "Island", "Swamp", "Mountain", "Forest"];
const kenrith = (cards: string[]) => deck(["Kenrith, the Returned King"], cards, { basics: B });

describe("detectors", () => {
  it.each(["Armageddon", "Ravages of War", "Jokulhaups", "Obliterate", "Sunder", "Ruination", "Winter Orb", "Blood Moon", "Back to Basics", "Magus of the Moon"])(
    "%s is mass land denial",
    (n) => expect(isMassLandDenial(card(n))).toBe(true),
  );
  // Scourglass spares lands; Stormtide Leviathan adds a land type; From the Ashes replaces the lands.
  it.each(["Strip Mine", "Wrath of God", "Farewell", "Cultivate", "Evacuation", "Forest", "Bojuka Bog", "Scourglass", "Stormtide Leviathan", "From the Ashes"])("%s is not", (n) =>
    expect(isMassLandDenial(card(n))).toBe(false),
  );
  it.each(["Time Warp", "Temporal Manipulation", "Nexus of Fate", "Expropriate", "Time Stretch", "Emrakul, the Aeons Torn"])(
    "%s gives extra turns",
    (n) => expect(isExtraTurn(card(n))).toBe(true),
  );
  it("Seedborn Muse is not an extra turn", () => expect(isExtraTurn(card("Seedborn Muse"))).toBe(false));

  it("combo timing", () => {
    // Demonic Consultation is an instant: it has to be cast the same turn as Thassa's Oracle.
    expect(comboTurn(card("Thassa's Oracle"), card("Demonic Consultation"))).toBe(3);
    expect(comboTurn(card("Isochron Scepter"), card("Dramatic Reversal"))).toBe(3);
    expect(comboTurn(card("Niv-Mizzet, Parun"), card("Curiosity"))).toBe(6);
    expect(comboTurn(card("Heliod, Sun-Crowned"), card("Walking Ballista"))).toBe(3);
    expect(comboTurn(card("Exquisite Blood"), card("Sanguine Bond"))).toBe(6);
    expect(comboTurn(card("Kiki-Jiki, Mirror Breaker"), card("Zealous Conscripts"))).toBe(6);
  });

  it("combo timing with more pieces, lands and zero-cost cards", () => {
    // Sol Ring (1), Arcane Signet (2) and Isochron Scepter (2) over turns 1-3 or 4, Dramatic Reversal (2) on the last turn.
    expect(comboTurn(card("Sol Ring"), card("Arcane Signet"), card("Isochron Scepter"), card("Dramatic Reversal"))).toBe(4);
    // Two lands need two land drops.
    expect(comboTurn(card("Forest"), card("Bojuka Bog"))).toBe(2);
    expect(comboTurn(card("Walking Ballista"))).toBe(1);
  });

  it("only true two-card combos count as two-card combos", () => {
    expect(isTwoCardCombo({ cards: ["A", "B"], result: "x" })).toBe(true);
    expect(isTwoCardCombo({ cards: ["A", "B"], result: "x", templates: ["Sacrifice outlet"] })).toBe(false);
    expect(isTwoCardCombo({ cards: ["A", "B", "C"], result: "x" })).toBe(false);
    expect(isTwoCardCombo({ cards: ["A", "B"], result: "x", relevant: false })).toBe(false);
  });

  it("finds whole and nearly-whole combos", () => {
    expect(findCombos(["Thassa's Oracle", "Demonic Consultation", "Sol Ring"]).map((c) => c.cards)).toEqual([["Thassa's Oracle", "Demonic Consultation"]]);
    const near = nearCombos(["Thassa's Oracle"]);
    expect(near.map((n) => n.missing).sort()).toEqual(["Demonic Consultation", "Tainted Pact"]);
    expect(new Set(KNOWN_TWO_CARD_COMBOS.map((c) => c.cards.join("+"))).size).toBe(KNOWN_TWO_CARD_COMBOS.length);
  });
});

describe("estimateBracket", () => {
  it("a clean deck is Bracket 2, and could be 1", () => {
    const r = estimateBracket(kenrith(["Sol Ring", "Cultivate", "Swords to Plowshares", "Wrath of God"]));
    expect(r.bracket).toBe(2);
    expect(r.name).toBe("Battlecruiser");
    expect(r.couldBeExhibition).toBe(true);
    expect(r.reasons).toEqual([]);
    expect(r.summary).toMatch(/Bracket 1/);
  });

  it("uses the bracket names of the December 2026 update", () => {
    expect(Object.values(BRACKETS).map((b) => b.name)).toEqual(["Exhibition", "Battlecruiser", "Clash", "High-Power", "Unlimited"]);
  });

  it("Sol Ring is not a Game Changer; 1 to 3 Game Changers is Bracket 3; 4 to 6 is Bracket 4; 7+ is Bracket 5", () => {
    expect(estimateBracket(kenrith(["Sol Ring"])).bracket).toBe(2);
    const three = estimateBracket(kenrith(["Rhystic Study", "Demonic Tutor", "Smothering Tithe"]));
    expect(three.bracket).toBe(3);
    expect(three.gameChangers).toHaveLength(3);
    expect(three.summary).toMatch(/^Bracket 3 \(Clash\)/);
    const four = estimateBracket(kenrith(["Rhystic Study", "Demonic Tutor", "Smothering Tithe", "Cyclonic Rift"]));
    expect(four.bracket).toBe(4);
    expect(four.reasons[0]).toMatchObject({ code: "game-changers", floor: 4 });
    expect(four.summary).toMatch(/^At least Bracket 4 \(High-Power\)/);
    const six = ["Rhystic Study", "Demonic Tutor", "Smothering Tithe", "Cyclonic Rift", "Vampiric Tutor", "Necropotence"];
    expect(estimateBracket(kenrith(six)).bracket).toBe(4);
    const seven = estimateBracket(kenrith([...six, "Teferi's Protection"]));
    expect(seven.bracket).toBe(5);
    expect(seven.reasons[0]).toMatchObject({ code: "game-changers", floor: 5 });
    expect(seven.summary).toMatch(/^Bracket 5 \(Unlimited\)/);
  });

  it("follows the December 14, 2026 Game Changer list from the card data", () => {
    // Added: Griselbrand and Sylvan Primordial (unbanned), Entomb, Demonic Consultation, Tainted Pact, Mana Drain, Mox Opal...
    for (const n of ["Griselbrand", "Sylvan Primordial", "Entomb", "Demonic Consultation", "Tainted Pact", "Mana Drain", "Mox Opal", "Mox Amber", "Gemstone Caverns"]) {
      expect(card(n).gameChanger, n).toBe(true);
    }
    // Removed: Biorhythm, Consecrated Sphinx.
    expect(card("Biorhythm").gameChanger).toBe(false);
    expect(card("Consecrated Sphinx").gameChanger).toBe(false);
    expect(card("Griselbrand").legalCommander).toBe("legal");
    expect(card("Sylvan Primordial").legalCommander).toBe("legal");
  });

  it("fast-mana Game Changers: none in Bracket 3, up to 3 in Bracket 4", () => {
    expect(FAST_MANA_GAME_CHANGERS.size).toBe(12);
    expect(isFastManaGameChanger(card("Mox Opal"))).toBe(true);
    expect(isFastManaGameChanger(card("Rhystic Study"))).toBe(false);
    // Not a Game Changer (any more), so not a fast-mana one either.
    expect(isFastManaGameChanger({ name: "Mox Opal", gameChanger: false })).toBe(false);
    const one = estimateBracket(kenrith(["Mox Opal"]));
    expect(one.bracket).toBe(4);
    expect(one.reasons[0]).toMatchObject({ code: "fast-mana", floor: 4, cards: ["Mox Opal"] });
    expect(one.reasons[0].message).toMatch(/Bracket 3 allows none/);
    expect(estimateBracket(kenrith(["Mox Opal", "Mox Diamond", "Chrome Mox"])).bracket).toBe(4);
    const four = estimateBracket(kenrith(["Mox Opal", "Mox Diamond", "Chrome Mox", "Mana Vault"]));
    expect(four.bracket).toBe(5);
    expect(four.reasons.find((r) => r.code === "fast-mana")).toMatchObject({ floor: 5 });
  });

  it("counts Game Changers in the command zone", () => {
    const r = estimateBracket(deck(["Thrasios, Triton Hero", "Tymna the Weaver"], [], { basics: ["Island"] }));
    expect(r.gameChangers).toEqual([]);
  });

  it("mass land denial is Bracket 5", () => {
    const r = estimateBracket(kenrith(["Armageddon"]));
    expect(r.bracket).toBe(5);
    expect(r.massLandDenial).toEqual(["Armageddon"]);
  });

  it("one extra-turn card is fine in any bracket; two or more is Bracket 4", () => {
    const one = estimateBracket(kenrith(["Time Warp"]));
    expect(one.bracket).toBe(2);
    expect(one.couldBeExhibition).toBe(true);
    expect(one.extraTurns).toEqual(["Time Warp"]);
    const two = estimateBracket(kenrith(["Time Warp", "Temporal Manipulation"]));
    expect(two.bracket).toBe(4);
    expect(two.reasons[0]).toMatchObject({ code: "extra-turns", floor: 4 });
  });

  it("two-card combos are Bracket 4, early or late", () => {
    const early = estimateBracket(kenrith(["Thassa's Oracle", "Demonic Consultation"]));
    expect(early.bracket).toBe(4);
    expect(early.combos[0]).toMatchObject({ early: true, earliestTurn: 3, twoCard: true, floor: 4 });
    // Thassa's Oracle is a Game Changer too, so check the combo reason directly.
    expect(early.reasons.some((r) => r.code === "two-card-combo")).toBe(true);

    const late = estimateBracket(kenrith(["Exquisite Blood", "Sanguine Bond"]));
    expect(late.bracket).toBe(4);
    expect(late.combos[0]).toMatchObject({ early: false, earliestTurn: 6, floor: 4 });
    expect(late.reasons[0]).toMatchObject({ code: "two-card-combo", floor: 4 });
    expect(late.reasons[0].message).toMatch(/Exquisite Blood \+ Sanguine Bond \(by turn 6\)\. Brackets 1 to 3 allow none\./);
  });

  it("takes combos from another source", () => {
    const custom = [{ cards: ["Sol Ring", "Arcane Signet"], result: "test" }];
    const r = estimateBracket(kenrith(["Sol Ring", "Arcane Signet"]), { combos: custom });
    expect(r.combos).toHaveLength(1);
    expect(r.bracket).toBe(4);
  });

  it("three-card combos, combos needing a template and helper-only combos are listed but don't raise the bracket", () => {
    const combos = [
      { cards: ["Sol Ring", "Arcane Signet", "Mind Stone"], result: "Infinite mana" },
      { cards: ["Sol Ring", "Arcane Signet"], result: "Infinite mana", templates: ["Sacrifice outlet"] },
      { cards: ["Sol Ring", "Mind Stone"], result: "Infinite storm count", relevant: false },
    ];
    const r = estimateBracket(kenrith(["Sol Ring", "Arcane Signet", "Mind Stone"]), { combos });
    expect(r.combos).toHaveLength(3);
    expect(r.combos.every((c) => !c.twoCard)).toBe(true);
    expect(r.bracket).toBe(2);
    expect(r.summary).toMatch(/2 combos that need three or more pieces/);
  });

  it("uses Spellbook's mana needed and bracket tags", () => {
    const d = kenrith(["Sol Ring", "Arcane Signet"]);
    const base = { cards: ["Sol Ring", "Arcane Signet"], result: "Win the game" };
    // A kicker or activation that needs 9 mana on the final turn makes it a late combo, still Bracket 4.
    expect(estimateBracket(d, { combos: [{ ...base, manaValueNeeded: 9 }] }).combos[0]).toMatchObject({ earliestTurn: 9, early: false, floor: 4 });
    // Spellbook's "Core" tag means it's fine in Bracket 2, however early.
    const core = estimateBracket(d, { combos: [{ ...base, bracketTag: "C" as const }] });
    expect(core.bracket).toBe(2);
    expect(core.couldBeExhibition).toBe(false);
    expect(core.summary).toMatch(/slow or clunky enough that Commander Spellbook allows it in Bracket 2/);
    expect(estimateBracket(d, { combos: [{ ...base, bracketTag: "R" as const }] }).bracket).toBe(4);
    // Spicy used to mean "fine in Bracket 3 late game"; Bracket 3 allows no two-card combos now.
    expect(estimateBracket(d, { combos: [{ ...base, bracketTag: "S" as const }] }).bracket).toBe(4);
  });

  it("ignores the maybeboard", () => {
    const r = estimateBracket([...kenrith([]), { card: card("Armageddon"), quantity: 1, board: "maybe" }]);
    expect(r.bracket).toBe(2);
  });
});

describe("cards that would finish a two-card combo", () => {
  const pairs = [["Exquisite Blood", "Sanguine Bond"], ["Kiki-Jiki, Mirror Breaker // Back", "Zealous Conscripts"]];
  it("names the missing piece and the card in the deck it pairs with, by front face and any case", () => {
    const m = comboFinishers(["Sanguine Bond", "kiki-jiki, mirror breaker"], pairs);
    expect([...m]).toEqual([
      ["exquisite blood", "Sanguine Bond"],
      ["zealous conscripts", "kiki-jiki, mirror breaker"],
    ]);
    // Both pieces in: nothing left to finish.
    expect(comboFinishers(["Sanguine Bond", "Exquisite Blood"], pairs).size).toBe(0);
  });

  it("marks suggestions only for a deck aimed at Bracket 3 or lower, and keeps the ids of cards a combo needs", () => {
    const pool = KNOWN_TWO_CARD_COMBOS;
    const v = (bracket: number) =>
      ({ deck: { settings: { targetBracket: bracket } }, commanders: [{ name: "Vito, Thorn of the Dusk Rose" }], cards: [{ name: "Sol Ring", board: "main" }] }) as unknown as Parameters<typeof comboWarnings>[0];
    expect(comboWarnings(v(3), pool)?.get("exquisite blood")).toBe("Vito, Thorn of the Dusk Rose");
    expect(comboWarnings(v(4), pool)).toBeUndefined();

    const kept = { source: "builtin" as const, combos: [], near: [{ combo: pool[4], missing: "Exquisite Blood", owned: false, oracleId: "o-blood" }] };
    const again = inputsFor({ commanders: [{ name: "Vito, Thorn of the Dusk Rose" }], cards: [] } as unknown as Parameters<typeof inputsFor>[0], kept, new Set());
    expect(again.near.find((n) => n.missing === "Exquisite Blood")).toMatchObject({ oracleId: "o-blood" });
  });
});
