import { matchNames } from "@/lib/cards/name-search";
import type { OwnedRow } from "@/lib/deck/store";

/**
 * ⌘K's card answers, shared by the server (src/lib/search.ts) and the device's own answer when it's
 * offline (src/components/shell/CommandPalette.tsx). Pure, so both read the same.
 */

/** An owned card as ⌘K shows it. `places` is null when the device doesn't know them (offline). */
export type PaletteCard = {
  oracleId: string;
  name: string;
  typeLine: string;
  /** Every copy, proxies included. */
  copies: number;
  proxies: number;
  /** Copies not held by a building or built deck. */
  free: number;
  /** Where the copies are, most first; "" for copies that need a home. */
  places: string[] | null;
};

/** Places named in the hint before "+N more". */
const MAX_PLACES = 2;

/** "2 owned · 1 free · Box 4", "3 owned · 1 proxy · 3 free · Box 4, Binder A", "1 owned · 1 free · needs a home". */
export function cardHint(c: Pick<PaletteCard, "copies" | "proxies" | "free" | "places">): string {
  const parts = [`${c.copies} owned`];
  if (c.proxies) parts.push(`${c.proxies} ${c.proxies === 1 ? "proxy" : "proxies"}`);
  parts.push(`${c.free} free`);
  if (c.places) {
    // Boxes and binders first: on a phone the end of the line is cut off, and "needs a home" can wait.
    const places = [...new Set(c.places.map((p) => p.trim()))];
    const named = [...places.filter(Boolean), ...(places.includes("") ? ["needs a home"] : [])];
    const shown = named.slice(0, MAX_PLACES);
    if (named.length > MAX_PLACES) shown.push(`+${named.length - MAX_PLACES} more`);
    if (shown.length) parts.push(shown.join(", "));
  }
  return parts.join(" · ");
}

/**
 * The cards you own whose names match, from what this device keeps for working offline: the card list
 * (src/lib/offline/card-index.ts) and how many copies you own and how many decks hold
 * (src/lib/offline/owned.ts). It doesn't know the boxes, so `places` is null. Same order as the server.
 */
export function deviceCards(
  list: readonly { oracleId: string; name: string; normName: string; typeLine: string }[],
  owned: ReadonlyMap<string, OwnedRow>,
  query: string,
  limit = 6,
): PaletteCard[] {
  return matchNames(list, query, limit, (c) => (owned.get(c.oracleId)?.[1] ?? 0) > 0).map((c) => {
    const [, copies, real, , placed] = owned.get(c.oracleId)!;
    const inDecks = placed.reduce((sum, [, n]) => sum + n, 0);
    return { oracleId: c.oracleId, name: c.name, typeLine: c.typeLine, copies, proxies: copies - real, free: Math.max(0, copies - inDecks), places: null };
  });
}
