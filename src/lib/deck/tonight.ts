/*
 * "Which deck tonight?": a pick from the decks you could take to a game, leaning towards the ones
 * that haven't been out lately. Pure, so the Play page can deal on the device (a pick fetches
 * nothing) and a test can hold the dice.
 */

export type TonightDeck = {
  id: number;
  /** idea, building, built or retired. */
  status: string;
  /** The day it was last played (YYYY-MM-DD), when it has been. */
  lastPlayed?: string;
};

/** A deck not played for this long (or never) is as likely as a deck gets. */
const REST_DAYS = 42;
/** How much likelier that is than a deck played today. */
const MOST = 7;

/**
 * The decks a pick is made from: the ones built or being built (they hold cards you can take);
 * with none of those, anything that isn't retired (an idea has no cards, but it's all there is).
 */
export function tonightPool<D extends TonightDeck>(decks: readonly D[]): D[] {
  const real = decks.filter((d) => d.status === "built" || d.status === "building");
  return real.length ? real : decks.filter((d) => d.status !== "retired");
}

const DAY = 86_400_000;

/** How strongly a deck is leant towards: 1 if it was played today, up to 7 after six weeks or more on the shelf. */
export function tonightWeight(lastPlayed: string | undefined, today: string): number {
  if (!lastPlayed) return MOST;
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${lastPlayed}T00:00:00Z`)) / DAY);
  if (!Number.isFinite(days)) return MOST;
  return 1 + (MOST - 1) * Math.min(1, Math.max(0, days) / REST_DAYS);
}

/**
 * One deck for tonight. `rand` is a number from 0 up to 1 (Math.random); `not` is the deck just
 * shown, so "Another" never deals the same one twice running when there's a choice.
 */
export function pickTonight<D extends TonightDeck>(decks: readonly D[], today: string, rand: number, not?: number): D | undefined {
  const pool = tonightPool(decks);
  const from = pool.length > 1 ? pool.filter((d) => d.id !== not) : pool;
  if (!from.length) return undefined;
  const weights = from.map((d) => tonightWeight(d.lastPlayed, today));
  let at = Math.min(Math.max(rand, 0), 0.999999) * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < from.length; i++) {
    at -= weights[i];
    if (at < 0) return from[i];
  }
  return from[from.length - 1];
}
