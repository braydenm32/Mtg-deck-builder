import { normName } from "@/lib/cards/normalize";
import type { OwnedRow } from "@/lib/deck/store";

/**
 * The deck's add-a-card search hits, with what you own: "own 2 · 1 free" from the device's owned
 * index (src/lib/offline/owned.ts), and owned cards first, in keeping with building from your cards.
 * No server code.
 */

export type HitOwned = { owned: number; free: number };

/** Copies you own, and how many no other deck holds (this deck's own copy counts as free for it). */
export function hitOwned(row: OwnedRow | undefined, deckId: number): HitOwned | undefined {
  if (!row || !row[1]) return undefined;
  const elsewhere = row[4].filter(([id]) => id !== deckId).reduce((n, [, q]) => n + q, 0);
  return { owned: row[1], free: Math.max(0, row[1] - elsewhere) };
}

/** "own 2 · 1 free", "own 1 · none free". */
export function ownedText(o: HitOwned): string {
  return `own ${o.owned} · ${o.free ? `${o.free} free` : "none free"}`;
}

/**
 * The hits in the order to show them: the card whose name you typed in full first (so Enter adds it),
 * then names with a word that starts with what you typed, then names that only have it mid-word
 * ("opt" in "Smuggler's Copter"). Within each: cards with a free copy, then other cards you own, then
 * the rest, each in the search's order.
 */
export function orderHits<T extends { oracleId: string; name: string }>(hits: readonly T[], query: string, owned: (oracleId: string) => HitOwned | undefined): T[] {
  const q = normName(query.trim());
  const rank = (h: T) => {
    const name = normName(h.name);
    if (q && name === q) return 0;
    const o = owned(h.oracleId);
    const have = o ? (o.free ? 1 : 2) : 3;
    const startsWord = !q || name.startsWith(q) || name.includes(` ${q}`);
    return startsWord ? have : have + 3;
  };
  return hits
    .map((h, i) => ({ h, i, r: rank(h) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.h);
}
