import type { TypicalDeck } from "@/db/schema";

export type { TypicalDeck };

/*
 * EDHREC's typical deck for a commander, in words for the Overview (pure: the device draws the
 * Overview too). The numbers come from src/lib/deck/typical.ts.
 */

/** A deck's own numbers to set beside the typical deck's (from the Overview's stats). */
export type DeckNumbers = { lands: number; types: Record<string, number>; averageManaValue: number };

/** The typical deck's average mana value of its spells, from its curve. */
export function typicalAverage(t: TypicalDeck): number | undefined {
  const n = t.curve.reduce((a, b) => a + b, 0);
  return n ? t.curve.reduce((sum, c, mv) => sum + c * mv, 0) / n : undefined;
}

const TYPE_WORD: Record<string, [string, string]> = {
  creature: ["creature", "creatures"],
  instant: ["instant", "instants"],
  sorcery: ["sorcery", "sorceries"],
  artifact: ["artifact", "artifacts"],
  enchantment: ["enchantment", "enchantments"],
  planeswalker: ["planeswalker", "planeswalkers"],
  battle: ["battle", "battles"],
};
const word = (t: string, n: number) => TYPE_WORD[t]?.[n === 1 ? 0 : 1] ?? t;

/**
 * One line on the typical deck, and where this deck differs from it most: "Typical Sheoldred decks
 * on EDHREC: 35 lands (27 basic), 20 creatures, 14 artifacts, 12 sorceries. Yours has 31 creatures
 * and 8 sorceries." A difference counts from 4 cards (or 0.4 of average mana value).
 */
export function typicalLine(t: TypicalDeck, commander: string, deck?: DeckNumbers): string | undefined {
  const who = commander.split(",")[0].split(" // ")[0];
  const types = Object.entries(t.types)
    .filter(([, n]) => n >= 1)
    .sort((a, b) => b[1] - a[1]);
  if (!t.lands && !types.length) return undefined;
  const parts: string[] = [];
  if (t.lands) parts.push(`${t.lands} lands${t.basics !== undefined ? ` (${t.basics} basic)` : ""}`);
  for (const [k, n] of types.slice(0, 4)) parts.push(`${n} ${word(k, n)}`);
  let line = `Typical ${who} decks on EDHREC: ${parts.join(", ")}.`;
  if (deck) {
    const diffs: { gap: number; text: string }[] = [];
    if (t.lands && Math.abs(deck.lands - t.lands) >= 4) diffs.push({ gap: Math.abs(deck.lands - t.lands), text: `${deck.lands} lands` });
    for (const [k, n] of types) {
      const mine = deck.types[k] ?? 0;
      if (Math.abs(mine - n) >= 4) diffs.push({ gap: Math.abs(mine - n), text: `${mine} ${word(k, mine)}` });
    }
    const avg = typicalAverage(t);
    if (avg !== undefined && Math.abs(deck.averageManaValue - avg) >= 0.4) diffs.push({ gap: 4, text: `an average mana value of ${deck.averageManaValue.toFixed(1)} (typical ${avg.toFixed(1)})` });
    const top = diffs.sort((a, b) => b.gap - a.gap).slice(0, 2);
    if (top.length) line += ` Yours has ${top.map((d) => d.text).join(" and ")}.`;
  }
  return line;
}

/**
 * Where the commander's decks on EDHREC sit by bracket, said for the bracket you aim for: "Most of
 * its decks on EDHREC are Bracket 4 (70%); 4% are Bracket 3." Undefined with too few decks to say.
 * EDHREC's bracket numbers are its own (from before the December 2026 update), close to the app's.
 */
export function bracketLine(t: TypicalDeck, target: number): string | undefined {
  const entries = Object.entries(t.brackets).filter(([b]) => /^[1-5]$/.test(b));
  const total = entries.reduce((n, [, c]) => n + c, 0);
  if (total < 50) return undefined;
  const [mostB, mostN] = entries.sort((a, b) => b[1] - a[1])[0];
  const pct = (n: number) => Math.round((n / total) * 100);
  const mine = t.brackets[String(target)] ?? 0;
  if (Number(mostB) === target) return `Most of its decks on EDHREC are Bracket ${target}, as you aim for (${pct(mostN)}%).`;
  return `Most of its decks on EDHREC are Bracket ${mostB} (${pct(mostN)}%); ${pct(mine)}% are Bracket ${target}, as you aim for.`;
}
