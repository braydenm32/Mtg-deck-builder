import type { LoadedDeck } from "@/lib/deck/loaded";
import { analyzeDeck } from "./analyze";
import { comboFinishers, comboPairs } from "./bracket";
import { findCombos, KNOWN_TWO_CARD_COMBOS, nearCombos, type Combo } from "./combos";
import { deckEntries } from "./entries";
import { targetBracketOf, type BuildSettings } from "./status";

/**
 * The deck overview's analysis, from the deck and what it needs from outside it (combos, and which
 * near-combos you could finish). Pure: the server calls it with fresh inputs (analyze() in
 * src/app/decks/[id]/data.ts), the device with the inputs it kept and the deck as its unsent edits
 * leave it.
 */

/** A combo one card away: the card it needs, whether you own it, and its id when the server knows it (to add it). */
export type NearCombo = { combo: Combo; missing: string; owned: boolean; oracleId?: string };

export type AnalysisInputs = {
  source: "spellbook" | "builtin";
  combos: Combo[];
  near: NearCombo[];
  /** Spellbook's combos for the deck, complete or one card away (see DeckCombos.pool). */
  pool?: Combo[];
};

export function finishAnalysis(v: Pick<LoadedDeck, "deck" | "commanders" | "cards">, inputs: AnalysisInputs) {
  const { validation, stats, bracket, advice } = analyzeDeck(deckEntries(v), {
    targetBracket: targetBracketOf(v.deck.settings),
    combos: inputs.combos,
    // The deck's own role targets (Deck settings), which the builder uses too.
    targets: (v.deck.settings as BuildSettings | null)?.targets,
    // EDHREC's typical land count, kept with the deck by its last build.
    typicalLands: (v.deck.settings as BuildSettings | null)?.lastBuild?.typicalLands,
  });
  return {
    advice: [...advice].sort((a, b) => a.priority - b.priority),
    validation,
    stats,
    bracket,
    comboSource: inputs.source,
    // Bracket-annotated (early, two-card, floor) where the bracket counted the combo.
    // Match by Spellbook id: two different combos can use the same cards.
    combos: inputs.combos.map((c) => bracket.combos.find((b) => (b.id ?? b.cards.join()) === (c.id ?? c.cards.join())) ?? c),
    // One card away: the ones you could finish from your collection first, then the most popular.
    near: [...inputs.near].sort((a, b) => Number(b.owned) - Number(a.owned)),
  };
}

export type DeckAnalysis = ReturnType<typeof finishAnalysis>;

/**
 * Combos found again for a deck that changed on the device: complete ones and ones a card away, from
 * the combos Spellbook gave for the deck as it was (or the built-in list). `ownedNames` says which
 * missing cards you own.
 */
export function inputsFor(v: Pick<LoadedDeck, "commanders" | "cards">, kept: AnalysisInputs, ownedNames: ReadonlySet<string>, limit = 30): AnalysisInputs {
  const names = [...v.commanders.map((c) => c.name), ...v.cards.filter((c) => c.board === "main").map((c) => c.name)];
  const pool = kept.source === "spellbook" ? (kept.pool ?? [...kept.combos, ...kept.near.map((n) => n.combo)]) : KNOWN_TWO_CARD_COMBOS;
  // The ids the server gave for the cards a combo needs (the device knows no others).
  const ids = new Map(kept.near.filter((n) => n.oracleId).map((n) => [n.missing, n.oracleId!]));
  const near = nearCombos(names, pool)
    .sort((a, b) => (b.combo.popularity ?? 0) - (a.combo.popularity ?? 0))
    .slice(0, limit)
    .map((n) => ({ ...n, owned: ownedNames.has(n.missing), ...(ids.has(n.missing) ? { oracleId: ids.get(n.missing) } : {}) }));
  return { source: kept.source, combos: findCombos(names, pool), near, pool: kept.pool };
}

/** The combos the deck's analysis knows of, complete or a card away (Spellbook's, or the ones the deck showed). */
export function comboPoolOf(inputs: Pick<AnalysisInputs, "combos" | "near" | "pool">): Combo[] {
  return inputs.pool ?? [...inputs.combos, ...inputs.near.map((n) => n.combo)];
}

/**
 * For a deck aimed at Bracket 3 or lower: cards that would finish a two-card combo with a card in the
 * deck (keyed by comboKey, with the card it pairs with), so suggestion lists can say so. Undefined
 * for Bracket 4 and up, which allow them.
 */
export function comboWarnings(v: Pick<LoadedDeck, "deck" | "commanders" | "cards">, pool: readonly Combo[]): Map<string, string> | undefined {
  if (targetBracketOf(v.deck.settings) > 3) return undefined;
  const names = [...v.commanders.map((c) => c.name), ...v.cards.filter((c) => c.board === "main").map((c) => c.name)];
  return comboFinishers(names, comboPairs(pool));
}
