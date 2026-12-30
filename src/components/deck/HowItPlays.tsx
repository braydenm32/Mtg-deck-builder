import type { DeckAnalysis } from "@/lib/deck/analysis";
import { deckEntries } from "@/lib/deck/entries";
import type { LoadedDeck } from "@/lib/deck/loaded";
import { howItPlays } from "@/lib/deck/plays";
import { deckSynergy, type SynergyReport } from "@/lib/deck/synergy";

/*
 * "How this deck plays" on the Overview: the plan, how it wins, what to keep in an opening hand and
 * where it's weak, each a few short lines worked out from the deck's own cards (src/lib/deck/plays.ts).
 * Nothing here asks a server, so the device draws it too; the mechanics come from the synergy
 * report when the page has one, and are read from the cards again when it hasn't (they're the same).
 */

const PARTS = [
  ["plan", "The plan"],
  ["wins", "How it wins"],
  ["keep", "Opening hand"],
  ["weak", "Where it’s weak"],
] as const;

export function HowItPlays({ v, a, synergy }: { v: LoadedDeck; a: DeckAnalysis; synergy?: SynergyReport }) {
  const entries = deckEntries(v);
  // Too few cards to say anything yet: don't read the deck's mechanics for nothing.
  if (!howItPlays(entries, { stats: a.stats })) return null;
  const mechanics = (synergy ?? deckSynergy(entries, { theme: v.deck.theme, combos: a.combos })).mechanics;
  const how = howItPlays(entries, { stats: a.stats, combos: a.combos, mechanics });
  if (!how) return null;
  return (
    <section className="min-w-0 rounded-2xl border border-line bg-panel" aria-labelledby="plays-h">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pb-1 pt-3">
        <h2 id="plays-h" className="text-lg font-semibold">
          How this deck plays
        </h2>
        <span className="text-xs text-muted">Worked out from its cards</span>
      </div>
      <dl className="divide-y divide-line">
        {PARTS.map(([key, label]) => (
          <div key={key} className="space-y-1 px-4 py-3">
            <dt className="text-sm font-semibold">{label}</dt>
            <dd className="space-y-1 text-sm text-muted">
              {how[key].map((line) => (
                <p key={line}>{line}</p>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
