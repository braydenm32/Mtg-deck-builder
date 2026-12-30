/**
 * A box or binder as pages of nine pockets, and the favourites shelf. The app knows which binder a
 * card is in but not which pocket, so the pages follow a sort you pick (colour, set, name or value).
 * One read brings the place's cards with what every sort needs (src/lib/collection/binder-data.ts);
 * the page then sorts and flips on the device, with nothing more to fetch. This file is the part
 * the device runs: no database code.
 */

export const POCKETS = 9;
/** The most cards read for one place: a very full box shows its first this many by name. */
export const BINDER_MAX = 2000;

export const BINDER_SORTS = ["colour", "set", "name", "value"] as const;
export type BinderSort = (typeof BINDER_SORTS)[number];
export const SORT_LABEL: Record<BinderSort, string> = { colour: "Colour", set: "Set", name: "Name", value: "Value" };

/** One pocket: a card's copies of one printing and finish in this place. */
export type BinderCard = {
  id: number;
  oracleId: string;
  name: string;
  image: string | null;
  quantity: number;
  foil: boolean;
  /** Where its colour sorts: white, blue, black, red, green, more than one, colourless, then lands. */
  colour: number;
  /** Newest set first, then the collector number: "2024-08-02|blb|0042". */
  set: string;
  /** Each copy's price in US dollars, when known. */
  price: number | null;
};

/** The binder order of a card's own colours ("W", "UB", ""): mono in WUBRG order, gold, colourless, lands last. */
export function colourOrder(colors: string, typeLine: string): number {
  if (!colors && /\bLand\b/.test(typeLine.split(" // ")[0])) return 7;
  if (!colors) return 6;
  if (colors.length > 1) return 5;
  return Math.max(0, "WUBRG".indexOf(colors));
}

/** The tag that puts a card's copies on the favourites shelf (either spelling finds them). */
export const FAVOURITE = "favourite";
const FAVOURITE_TAGS = new Set([FAVOURITE, "favorite"]);
export const isFavouriteTag = (tag: string) => FAVOURITE_TAGS.has(tag.trim().toLowerCase());

/** The cards in the order a sort puts them; ties go by name, so a page never shuffles. */
export function sortBinder(cards: readonly BinderCard[], sort: BinderSort): BinderCard[] {
  const byName = (a: BinderCard, b: BinderCard) => a.name.localeCompare(b.name) || a.id - b.id;
  const order: Record<BinderSort, (a: BinderCard, b: BinderCard) => number> = {
    colour: (a, b) => a.colour - b.colour || byName(a, b),
    // Newest set first, in collector-number order inside a set.
    set: (a, b) => b.set.slice(0, 10).localeCompare(a.set.slice(0, 10)) || a.set.localeCompare(b.set) || byName(a, b),
    name: byName,
    value: (a, b) => (b.price ?? -1) - (a.price ?? -1) || byName(a, b),
  };
  return [...cards].sort(order[sort]);
}

/** The cards dealt into pages of nine pockets (the last page may be part full). */
export function binderPages<T>(cards: readonly T[], pockets = POCKETS): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < cards.length; i += pockets) pages.push(cards.slice(i, i + pockets));
  return pages;
}

/** "Page 3 of 14", or "Pages 3 and 4 of 14" for an open binder (two pages side by side). */
export function pageWords(first: number, shown: number, pages: number): string {
  const last = Math.min(pages, first + shown - 1);
  return last > first ? `Pages ${first} and ${last} of ${pages}` : `Page ${first} of ${pages}`;
}
