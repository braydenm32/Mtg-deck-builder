import { DEFAULT_PROXY_ABOVE_USD } from "@/lib/deck/budget";

/**
 * Cues while scanning: which cards a deck is missing or the want list asks for, loaded once with the
 * Scan page (src/lib/collection/scan-needs.ts) so each scan looks them up on the phone, with no
 * request per card. Pure: the scanner imports this on the device.
 */

/** A deck that is missing cards. `claims`: it holds your copies (building or built), so one copy fills it; an idea only lists cards you don't own at all. */
export type CueDeck = { id: number; name: string; claims: boolean };

export type ScanCues = {
  decks: CueDeck[];
  /** Card (oracle id) → the decks missing it, as indexes into `decks`. */
  needs: Record<string, number[]>;
  /** Card (oracle id) → copies the want list asks for. */
  wants: Record<string, number>;
};

export const NO_CUES: ScanCues = { decks: [], needs: {}, wants: {} };

/**
 * A copy at or above this (US dollars) gets the valuable-card cue: the same line the deck builder
 * draws for a card "far too expensive" to buy (src/lib/deck/budget.ts).
 */
export const VALUABLE_USD = DEFAULT_PROXY_ABOVE_USD;

export const isValuable = (usd: number | null | undefined) => usd != null && usd >= VALUABLE_USD;

export type CardCue = { decks: string[]; wanted: boolean };

/** What to say about a scanned card: the decks missing it (not the one it's being scanned into) and the want list. */
export function cueFor(cues: ScanCues, oracleId: string | undefined, skipDeckId?: number): CardCue | undefined {
  if (!oracleId) return undefined;
  const decks = (cues.needs[oracleId] ?? []).map((i) => cues.decks[i]).filter((d) => d && d.id !== skipDeckId).map((d) => d.name);
  const wanted = (cues.wants[oracleId] ?? 0) > 0;
  return decks.length || wanted ? { decks, wanted } : undefined;
}

/**
 * The cues once a copy of the card has joined the collection: the idea decks no longer lack it, the
 * first deck that holds copies has its copy, and the want list asks for one fewer. So the next copy
 * scanned only says what's still true.
 */
export function afterAdded(cues: ScanCues, oracleId: string | undefined, intoDeckId?: number): ScanCues {
  if (!oracleId || !(oracleId in cues.needs || oracleId in cues.wants)) return cues;
  const needs = { ...cues.needs };
  const wants = { ...cues.wants };
  const list = needs[oracleId] ?? [];
  // A copy scanned into a deck goes to that deck; otherwise the first deck that's missing it can take it.
  const filled = list.find((i) => cues.decks[i]?.id === intoDeckId) ?? list.find((i) => cues.decks[i]?.claims);
  const left = list.filter((i) => i !== filled && cues.decks[i]?.claims);
  if (left.length) needs[oracleId] = left;
  else delete needs[oracleId];
  if ((wants[oracleId] ?? 0) > 1) wants[oracleId] -= 1;
  else delete wants[oracleId];
  return { ...cues, needs, wants };
}

/** "Korvold needs it", "Korvold and Ezuri need it", "Korvold and 2 other decks need it", "On your want list". */
export function cueText(c: CardCue | undefined): string | null {
  if (!c) return null;
  const [first, second] = c.decks;
  const decks =
    c.decks.length === 0
      ? ""
      : c.decks.length === 1
        ? `${first} needs it`
        : c.decks.length === 2
          ? `${first} and ${second} need it`
          : `${first} and ${c.decks.length - 1} other decks need it`;
  if (decks && c.wanted) return `${decks}, and it's on your want list`;
  return decks || (c.wanted ? "On your want list" : null);
}
