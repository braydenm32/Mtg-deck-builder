import type { PreconSummary } from "./precons";

/* How much a precon adds to your collection, in numbers (pure: the precon picker uses it too). */

const isBasicLand = (name: string) => /^(?:Snow-Covered )?(?:Plains|Island|Swamp|Mountain|Forest)$|^Wastes$/.test(name);

export type PreconOwned = {
  /** Different cards, basic lands aside. */
  cards: number;
  /** Of those, how many you own a copy of. */
  owned: number;
  /** Cards you don't own that an active deck of yours has an open slot for. */
  fills: number;
};

/** Count a card list against what you own and what your decks lack. Pure. */
export function weigh(names: readonly string[], owns: (name: string) => boolean, lacks: (name: string) => boolean): PreconOwned {
  const cards = names.filter((n) => !isBasicLand(n));
  const owned = cards.filter(owns).length;
  return { cards: cards.length, owned, fills: cards.filter((n) => !owns(n) && lacks(n)).length };
}

/** The precon (of those worked out) with the most cards new to you; undefined when none adds any. */
export function addsMost(list: readonly PreconSummary[], owned: Record<string, PreconOwned>): { precon: PreconSummary; added: number } | undefined {
  let best: { precon: PreconSummary; added: number } | undefined;
  for (const p of list) {
    const o = owned[p.fileName];
    if (!o) continue;
    const added = o.cards - o.owned;
    if (added > 0 && (!best || added > best.added)) best = { precon: p, added };
  }
  return best;
}
