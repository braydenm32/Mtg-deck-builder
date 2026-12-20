import type { decks } from "@/db/schema";
import type { Bracket } from "./bracket";
import type { Targets } from "./build";
import type { Aesthetic } from "@/lib/aesthetic/settings";

/*
 * A deck's status labels and build settings, with no database code, so pages drawn on the device
 * (src/components/offline/DeviceTabs.tsx) can use them too. src/lib/deck/store.ts re-exports them.
 */

export type DeckStatus = (typeof decks.$inferSelect)["status"];
export const STATUS_LABEL: Record<DeckStatus, string> = { idea: "Idea", building: "Building", built: "Built", retired: "Retired" };
/** Decks in these states hold on to the copies placed in them. */
export const CLAIMING: DeckStatus[] = ["building", "built"];

export type BuildSettings = {
  targets?: Partial<Targets>;
  suggestUnowned?: boolean;
  maxPrice?: number;
  /** The Commander bracket this deck aims for. Brayden's pods play Bracket 3, so that's the default. */
  targetBracket?: Bracket;
  /** A look to build around on top of the theme (full art, borderless, an artist), or null for none. */
  aesthetic?: Aesthetic | null;
  /** Cards you took out of the deck (oracle IDs, oldest first): rebuilds leave them out until you add them back. */
  cut?: string[];
  /** What the last build did and why, shown on the Overview (written by rebuildDeck). */
  lastBuild?: BuildNote;
};

/** The builder's notes on its last build of a deck. */
export type BuildNote = {
  /** When it was built (ISO). */
  at: string;
  /** The builder's warnings: roles it couldn't fill, cards left out for the bracket. */
  warnings: string[];
  /** Spells picked only to fill a slot (no EDHREC play rate with this commander, no theme fit). */
  filler: number;
  /** How the land count was chosen, in a sentence. */
  lands?: string;
  /** EDHREC's typical land count for the commander, which the Overview's land advice leans on too. */
  typicalLands?: number;
  /** Ramp cards in the build. */
  ramp?: number;
  /** The EDHREC page the build used, when it was a bracket's own ("upgraded" for Bracket 3). */
  edhrec?: string;
  /** Two-card combos Commander Spellbook found after the build (it's asked after the build is saved). */
  found?: string[];
};

/** The bracket new decks aim for unless the deck says otherwise. */
export const DEFAULT_TARGET_BRACKET: Bracket = 3;
export const targetBracketOf = (settings: unknown): Bracket => (settings as BuildSettings | null)?.targetBracket ?? DEFAULT_TARGET_BRACKET;

/** At most this many cut cards are remembered per deck; past it the oldest are let back first. */
export const CUT_LIMIT = 200;

/** The cards you cut from a deck, which its rebuilds leave out. */
export const cutOf = (settings: unknown): string[] => (settings as BuildSettings | null)?.cut ?? [];

/** Settings with `oracleId` added to the cut list (newest last), or undefined when it's already there. */
export function withCut(settings: unknown, oracleId: string): BuildSettings | undefined {
  const cut = cutOf(settings);
  if (cut.includes(oracleId)) return undefined;
  return { ...((settings as BuildSettings | null) ?? {}), cut: [...cut, oracleId].slice(-CUT_LIMIT) };
}

/** Settings with `oracleIds` taken off the cut list, or undefined when none of them was on it. */
export function withoutCut(settings: unknown, oracleIds: Iterable<string>): BuildSettings | undefined {
  const cut = cutOf(settings);
  if (!cut.length) return undefined;
  const drop = new Set(oracleIds);
  const kept = cut.filter((id) => !drop.has(id));
  return kept.length === cut.length ? undefined : { ...((settings as BuildSettings | null) ?? {}), cut: kept };
}
