import { hasAnyLook, joinOr, looksLabel } from "./looks";

/*
 * A deck's aesthetic: a second layer on top of its theme ("Vampires" + "full art"). Kept in the
 * deck's build settings (decks.settings.aesthetic). Pure and client-safe.
 */

/** How hard the builder leans on the look: a nudge, a strong pull, or nothing else allowed. */
export type Strength = "prefer" | "strong" | "only";

export type Aesthetic = {
  /** Printing looks and artists ("fullart", "artist:Rebecca Guay"); a copy needs any one of them. */
  looks?: string[];
  /** Scryfall art tags, by slug ("vampire", "full-moon"): what the picture shows; it needs any one of them. */
  tags?: string[];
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
export const hasAesthetic = (a: Aesthetic | null | undefined): a is Aesthetic => !!a && (!!a.looks?.length || !!a.tags?.length);

/** An art tag's name from its slug: "full-moon" -> "full moon". */
export const tagLabel = (slug: string) => slug.replace(/-/g, " ");

/** The art tags in a few words: "Art: vampire or full moon". */
export const tagsLabel = (tags: readonly string[]) => (tags.length ? `Art: ${joinOr(tags.map(tagLabel))}` : "");

/** The look in a few words, for badges and reasons: "Full art or Borderless · Art: vampire". */
export function aestheticLabel(a: Aesthetic | null | undefined): string {
  if (!hasAesthetic(a)) return "";
  return [a.looks?.length ? looksLabel(a.looks) : "", tagsLabel(a.tags ?? [])].filter(Boolean).join(" · ");
}

/**
 * How well one copy (or printing) fits the look, 0..1: it needs one of the looks (when the deck
 * asks for any) and a picture with one of the art tags (when it asks for any). `tagged` says
 * whether its picture has one of the deck's tags. A number so softer matches (vibes) can join in.
 */
export function lookFit(a: Aesthetic, looks: readonly string[], tagged = false): number {
  if (a.looks?.length && !hasAnyLook(looks, a.looks)) return 0;
  if (a.tags?.length && !tagged) return 0;
  return 1;
}

/** A fit counts as "in the look" from here up. */
export const FITS = 0.5;
