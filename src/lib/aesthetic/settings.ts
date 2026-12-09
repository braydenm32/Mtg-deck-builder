import { hasAnyLook, looksLabel } from "./looks";

/*
 * A deck's aesthetic: a second layer on top of its theme ("Vampires" + "full art"). Kept in the
 * deck's build settings (decks.settings.aesthetic). Pure and client-safe.
 */

/** How hard the builder leans on the look: a nudge, a strong pull, or nothing else allowed. */
export type Strength = "prefer" | "strong" | "only";

export type Aesthetic = {
  /** Printing looks and artists ("fullart", "artist:Rebecca Guay"); a copy needs any one of them. */
  looks?: string[];
  strength?: Strength;
};

export const STRENGTHS: { id: Strength; label: string; help: string }[] = [
  { id: "prefer", label: "Prefer", help: "Cards in the look win close calls; the deck’s plan comes first." },
  { id: "strong", label: "Strongly prefer", help: "Cards in the look come first unless they’re weak for the deck." },
  { id: "only", label: "Only", help: "Only cards in the look (basic lands aside). The deck may come out short." },
];

export const DEFAULT_STRENGTH: Strength = "prefer";

export const strengthOf = (a: Aesthetic | null | undefined): Strength => a?.strength ?? DEFAULT_STRENGTH;

/** Does the deck have a look to build around? */
export const hasAesthetic = (a: Aesthetic | null | undefined): a is Aesthetic => !!a && !!a.looks?.length;

/** The look in a few words, for badges and reasons: "Full art or Borderless". */
export function aestheticLabel(a: Aesthetic | null | undefined): string {
  if (!hasAesthetic(a)) return "";
  return looksLabel(a.looks ?? []);
}

/**
 * How well one copy (or printing) fits the look: 1 or 0 today. Kept as a number so softer
 * matches (art subjects, vibes) can join in without changing the callers.
 */
export function lookFit(a: Aesthetic, looks: readonly string[]): number {
  return hasAnyLook(looks, a.looks ?? []) ? 1 : 0;
}

/** A fit counts as "in the look" from here up. */
export const FITS = 0.5;
