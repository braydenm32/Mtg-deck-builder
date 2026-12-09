/*
 * How a printing looks, for decks built around an aesthetic ("full art only", "all borderless",
 * "Rebecca Guay's art"). Pure and client-safe: the card download stores each printing's looks
 * (printings.looks), the builder and the Look tab read them.
 *
 * A look belongs to a printing, and foil and etched to the copy you hold: a foil-capable printing
 * says "foil", but only a copy whose finish is foil counts as foil in a deck (copyLooks).
 */

export type LookId = "fullart" | "borderless" | "showcase" | "extendedart" | "retro" | "foil" | "etched" | "textless" | "secretlair";

export const LOOKS: { id: LookId; label: string; help: string }[] = [
  { id: "fullart", label: "Full art", help: "The picture fills the card, text over the art" },
  { id: "borderless", label: "Borderless", help: "No border round the picture" },
  { id: "showcase", label: "Showcase", help: "A set’s special themed frame" },
  { id: "extendedart", label: "Extended art", help: "The picture runs to the card’s sides" },
  { id: "retro", label: "Retro frame", help: "The old frame, from the first cards or a retro reprint" },
  { id: "foil", label: "Foil", help: "Copies you hold in foil (or etched foil)" },
  { id: "etched", label: "Etched foil", help: "Copies you hold in etched foil" },
  { id: "textless", label: "Textless", help: "Picture only, no rules text" },
  { id: "secretlair", label: "Secret Lair", help: "Printed in a Secret Lair drop" },
];

const LOOK_IDS = new Set<string>(LOOKS.map((l) => l.id));
export const ARTIST_PREFIX = "artist:";

export const isLookId = (s: string): s is LookId => LOOK_IDS.has(s);
export const artistLook = (name: string) => `${ARTIST_PREFIX}${name.trim()}`;
export const artistOf = (look: string) => (look.startsWith(ARTIST_PREFIX) ? look.slice(ARTIST_PREFIX.length) : undefined);

/** "Full art", "Art by Rebecca Guay". */
export function lookLabel(look: string): string {
  const artist = artistOf(look);
  if (artist) return `Art by ${artist}`;
  return LOOKS.find((l) => l.id === look)?.label ?? look;
}

/** The looks in a short line: "Full art or Borderless", "Full art, Showcase or 2 more". */
export function looksLabel(looks: readonly string[]): string {
  return joinOr(
    looks.map((l) => {
      const artist = artistOf(l);
      return artist ? artist : lookLabel(l);
    }),
  );
}

/** "A or B", "A, B or C", "A, B or 2 more". */
export function joinOr(labels: readonly string[]): string {
  if (labels.length <= 2) return labels.join(" or ");
  if (labels.length === 3) return `${labels[0]}, ${labels[1]} or ${labels[2]}`;
  return `${labels[0]}, ${labels[1]} or ${labels.length - 2} more`;
}

/** The fields of a Scryfall card object that decide its looks. */
export type LookSource = {
  set: string;
  full_art?: boolean;
  border_color?: string;
  frame?: string;
  frame_effects?: string[];
  finishes?: string[];
  textless?: boolean;
  artist?: string;
  card_faces?: { artist?: string }[];
};

/** A printing's looks, in LOOKS order, then its artist ("artist:Name"). */
export function printingLooks(c: LookSource): string[] {
  const out: string[] = [];
  const fx = c.frame_effects ?? [];
  const finishes = c.finishes ?? ["nonfoil"];
  if (c.full_art || fx.includes("fullart")) out.push("fullart");
  if (c.border_color === "borderless") out.push("borderless");
  if (fx.includes("showcase")) out.push("showcase");
  if (fx.includes("extendedart")) out.push("extendedart");
  if (c.frame === "1993" || c.frame === "1997") out.push("retro");
  if (finishes.includes("foil") || finishes.includes("etched")) out.push("foil");
  if (finishes.includes("etched")) out.push("etched");
  if (c.textless) out.push("textless");
  if (c.set.toLowerCase() === "sld" || c.set.toLowerCase() === "slp") out.push("secretlair");
  const artist = c.artist ?? c.card_faces?.find((f) => f.artist)?.artist;
  if (artist) out.push(artistLook(artist));
  return out;
}

/**
 * The looks of one copy: the printing's, with foil and etched kept only when the copy is in that
 * finish (an etched copy is foil too).
 */
export function copyLooks(looks: readonly string[], finish: string): string[] {
  return looks.filter((l) => (l === "foil" ? finish === "foil" || finish === "etched" : l === "etched" ? finish === "etched" : true));
}

/** Does a copy (or printing) with these looks have any of the wanted ones? */
export function hasAnyLook(looks: readonly string[], wanted: readonly string[]): boolean {
  if (!wanted.length) return false;
  return wanted.some((w) => looks.includes(w));
}

