import type { BuildResult, Candidate } from "./build";

/** A card "A deck can have any number of" needs this much theme fit before the deck runs a pile of it. */
const THEME_FIT = 0.8;

/**
 * Cards a deck can run any number of (Relentless Rats, Shadowborn Apostle, Persistent Petitioners):
 * when the builder picked one that is the deck's theme, your other free copies go in too, each in
 * place of the weakest pick that does no counted job (ramp, card draw, removal, wipes) and isn't a
 * land or locked. Only copies you own: it never suggests buying more. Pure: the build's result in,
 * a new one out (src/lib/deck/build.ts picks one copy of everything).
 */
export function fillAnyNumber(result: BuildResult, pool: readonly Candidate[]): BuildResult {
  const byId = new Map(pool.map((c) => [c.oracleId, c]));
  const piles = result.cards.filter((b) => {
    const c = byId.get(b.oracleId);
    return c?.anyNumber && c.theme >= THEME_FIT && !b.locked && !b.acquire && c.available > b.quantity;
  });
  if (!piles.length) return result;
  // The picks that can make room, weakest first.
  const spare = result.cards
    .filter((b) => !b.locked && (b.role === "theme" || b.role === "other") && !piles.includes(b) && !byId.get(b.oracleId)?.anyNumber)
    .sort((a, b) => a.score - b.score);
  const out = new Map(result.cards.map((b) => [b.oracleId, { ...b }]));
  for (const pile of piles) {
    const card = byId.get(pile.oracleId)!;
    const row = out.get(pile.oracleId)!;
    while (row.quantity < card.available && spare.length) {
      const gone = spare.shift()!;
      const left = out.get(gone.oracleId)!;
      left.quantity -= 1;
      if (left.quantity <= 0) out.delete(gone.oracleId);
      row.quantity += 1;
    }
    if (row.quantity > pile.quantity) row.reason = `${row.reason}${row.reason ? " · " : ""}${row.quantity} copies of yours`;
  }
  const cards = [...out.values()];
  const total = cards.reduce((n, b) => n + b.quantity, 0);
  const toAcquire = cards.filter((b) => b.acquire).reduce((n, b) => n + b.quantity, 0);
  return { ...result, cards, counts: { ...result.counts, total, owned: total - toAcquire, toAcquire } };
}
