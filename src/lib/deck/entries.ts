import type { DeckRow, LoadedDeck } from "@/lib/deck/loaded";
import type { DeckCardInput, DeckEntry } from "./types";

/**
 * The deck's companion: a maybeboard card that came in as the companion of an imported list, or one
 * you tagged "Companion". The deck has no board of its own for it, so it waits on the maybeboard.
 */
export const isCompanionRow = (c: Pick<DeckRow, "board" | "reason" | "tags">) =>
  c.board === "maybe" && (c.reason === "Companion (imported)" || (c.tags ?? []).some((t) => t.trim().toLowerCase() === "companion"));

/**
 * A loaded deck as DeckEntry[] for the analysis modules: commanders, the 99, the companion (so its
 * condition is checked) and (optionally) the rest of the maybeboard. No database code, so the device
 * can analyse a deck too.
 */
export function deckEntries(v: Pick<LoadedDeck, "commanders" | "cards">, opts: { maybe?: boolean } = {}): DeckEntry<DeckCardInput & { row?: DeckRow }>[] {
  return [
    ...v.commanders.map((c) => ({ card: c, quantity: 1, board: "commander" as const })),
    ...v.cards
      .filter((c) => c.board === "main" || isCompanionRow(c) || (opts.maybe && c.board === "maybe"))
      .map((c) => ({ card: { ...c, row: c }, quantity: c.quantity, board: isCompanionRow(c) ? ("companion" as const) : (c.board as "main" | "maybe") })),
  ];
}
