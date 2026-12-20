/**
 * The game-night pack list: for the two or three decks you're taking, the tokens they make (all of
 * them, together), the counters and markers to bring (from each card's rules text and keywords), and
 * what isn't in each deck yet. Pure, so it can be tested; the page (src/app/decks/game-night) reads
 * the decks and their tokens.
 */

type CardText = { name: string; oracleText: string | null; typeLine: string | null; keywords?: string[] | null };

/** A counter, dice or marker to bring, and how to spot the cards that need it. */
const MARKERS: { label: string; test: (text: string, type: string, keywords: string[]) => boolean }[] = [
  { label: "+1/+1 counters", test: (t) => /\+1\/\+1 counter/.test(t) },
  { label: "−1/−1 counters", test: (t) => /-1\/-1 counter/.test(t) },
  { label: "Poison counters", test: (t, _, k) => /poison counter/.test(t) || k.some((x) => /^(infect|toxic|poisonous)$/.test(x)) },
  { label: "Loyalty dice", test: (_, type) => /planeswalker/.test(type) },
  { label: "Energy", test: (t) => /\{e\}/.test(t) },
  { label: "Experience counters", test: (t) => /experience counter/.test(t) },
  { label: "The monarch", test: (t) => /\bthe monarch\b/.test(t) },
  { label: "The initiative and the Undercity", test: (t) => /\bthe initiative\b/.test(t) },
  { label: "A dungeon", test: (t) => /venture into the dungeon/.test(t) },
  { label: "The city’s blessing", test: (t, _, k) => /city's blessing|city’s blessing/.test(t) || k.includes("ascend") },
  { label: "Day and night", test: (t, _, k) => k.some((x) => /^(daybound|nightbound)$/.test(x)) || /it becomes (day|night)/.test(t) },
  { label: "The Ring", test: (t) => /the ring tempts you/.test(t) },
  { label: "Speed", test: (t) => /start your engines/.test(t) },
  { label: "Shield counters", test: (t) => /shield counter/.test(t) },
  { label: "Stun counters", test: (t) => /stun counter/.test(t) },
  { label: "Time counters", test: (t, _, k) => /time counter/.test(t) || k.includes("suspend") },
  { label: "Charge counters", test: (t) => /charge counter/.test(t) },
  { label: "Oil counters", test: (t) => /oil counter/.test(t) },
  { label: "Rad counters", test: (t) => /rad counter/.test(t) },
  { label: "Lore counters", test: (_, type) => /\bsaga\b/.test(type) },
];

export type Marker = { label: string; cards: string[] };

/** The counters and markers a deck's cards call for, in the list's order, each with its cards A to Z. */
export function markersFor(list: readonly CardText[]): Marker[] {
  const out: Marker[] = [];
  for (const m of MARKERS) {
    const cards = list
      .filter((c) => m.test((c.oracleText ?? "").toLowerCase(), (c.typeLine ?? "").toLowerCase(), (c.keywords ?? []).map((k) => k.toLowerCase())))
      .map((c) => c.name);
    if (cards.length) out.push({ label: m.label, cards: [...new Set(cards)].sort((a, b) => a.localeCompare(b)) });
  }
  return out;
}

export type ForDeck<T> = { deckId: number; deckName: string; items: T[] };
export type Packed = { label: string; sub?: string | null; image?: string | null; decks: { deckId: number; deckName: string; cards: string[] }[] };

/**
 * One list for the evening: the same token (or marker) from several decks once, with each deck and
 * its cards that make it. Most-used first.
 */
export function combine<T>(perDeck: readonly ForDeck<T>[], key: (t: T) => string, show: (t: T) => Omit<Packed, "decks">, cardsOf: (t: T) => string[]): Packed[] {
  const by = new Map<string, Packed>();
  for (const d of perDeck)
    for (const t of d.items) {
      const k = key(t);
      const p = by.get(k) ?? { ...show(t), decks: [] };
      const had = p.decks.find((x) => x.deckId === d.deckId);
      if (had) had.cards = [...new Set([...had.cards, ...cardsOf(t)])];
      else p.decks.push({ deckId: d.deckId, deckName: d.deckName, cards: cardsOf(t) });
      by.set(k, p);
    }
  const count = (p: Packed) => p.decks.reduce((n, d) => n + d.cards.length, 0);
  return [...by.values()].sort((a, b) => b.decks.length - a.decks.length || count(b) - count(a) || a.label.localeCompare(b.label));
}

type Slot = { state: string; quantity: number; board?: string };

/** What isn't in the deck yet: copies to take from your boxes, ones in other decks, and cards to buy or proxy. */
export function stillToGet(v: { commanderSlots: readonly Slot[]; cards: readonly Slot[] }): { boxes: number; otherDecks: number; toGet: number } {
  const slots = [...v.commanderSlots, ...v.cards.filter((c) => c.board === "main")].filter((c) => c.state !== "placed");
  const sum = (f: (s: Slot) => boolean) => slots.filter(f).reduce((n, c) => n + c.quantity, 0);
  return {
    boxes: sum((c) => c.state === "free" || c.state === "shared"),
    otherDecks: sum((c) => c.state === "other-deck"),
    toGet: sum((c) => c.state === "not-owned" || c.state === "no-data"),
  };
}

/** Deck ids from the address (?d=3,7,12): numbers only, each once, at most `max`. */
export function pickedDecks(raw: string | string[] | undefined, max = 4): number[] {
  const s = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
  return [...new Set(s.split(",").map((x) => Number.parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);
}
