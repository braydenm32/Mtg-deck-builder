import Link from "next/link";
import type { LoadedDeck } from "@/app/decks/[id]/data";
import type { PriceView } from "@/lib/money";
import type { BuildSettings } from "@/lib/deck/status";
import { comboWarnings } from "@/lib/deck/analysis";
import type { Combo } from "@/lib/deck/combos";
import { pairUpgrades } from "@/lib/deck/upgrade-pairs";
import { AverageCompare } from "./AverageCompare";
import { BudgetUpgrades } from "./BudgetUpgrades";
import { CollectionSwaps } from "./CollectionSwaps";
import { DeckToast } from "./DeckRowActions";
import { DeckRows, RowGroup } from "./DeckRows";

/**
 * The deck's Upgrades tab, owned first: cards the builder suggests that you now have a
 * free copy of, then the ones that would make this deck but sit in your other decks, then the cards to
 * buy or proxy, shown last and quietly (Brayden's answer 6). The lists are the builder's, as the old
 * tab shows them; this only orders them by where the card is. `combos` (the deck's known combos) marks
 * a suggestion that would finish a two-card combo when the deck aims at Bracket 3 or lower.
 */
export function UpgradesView({ v, pv, combos = [] }: { v: LoadedDeck; pv: PriceView; combos?: readonly Combo[] }) {
  // The builder's upgrades and the cards it wanted from your other decks, best first (the old tab's order).
  const all = v.cards.filter((c) => c.board === "upgrade" || c.board === "wanted").sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const free = all.filter((c) => c.state === "free" || c.state === "shared");
  const toGet = all.filter((c) => c.state === "not-owned" || c.state === "no-data");
  const elsewhere = all.filter((c) => !free.includes(c) && !toGet.includes(c));
  if (!all.length) {
    return (
      <div className="space-y-4">
        <CollectionSwaps deckId={v.deck.id} />
        <div className="rounded-2xl border border-line bg-panel p-4">
          <p className="font-semibold">No upgrades to suggest</p>
          <p className="text-sm text-muted">Your own cards are already the strongest picks the builder found. Rebuilding the deck refreshes this list.</p>
          <Link className="mt-2 inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm font-medium hover:bg-background" href={`/decks/${v.deck.id}#settings`}>
            Rebuild in Deck settings
          </Link>
        </div>
        <AverageCompare deckId={v.deck.id} />
        <DeckToast />
      </div>
    );
  }
  const owned = free.length > 0 || elsewhere.length > 0;
  // Each suggestion with the deck card it would replace, job for job (worked out from the deck as it is now).
  const pairs = pairUpgrades(v.cards, (v.deck.settings as BuildSettings | null)?.targets);
  // The builder leaves these out, but cards added since can make one (Bracket 3 and lower allow none).
  const finish = comboWarnings(v, combos);
  return (
    <div className="space-y-4">
      <CollectionSwaps deckId={v.deck.id} />
      <p className="text-sm text-muted">Cards that would beat your weakest picks. Swap puts one in for the card it names, doing the same job; Add locks it in on top.</p>
      <div className={`grid min-w-0 gap-6 ${owned && toGet.length ? "min-[900px]:grid-cols-2 min-[900px]:items-start" : ""}`}>
        {owned && (
          <div className="min-w-0 space-y-6">
            {free.length > 0 && (
              <RowGroup title="Free in your collection" count={free.length}>
                <DeckRows deckId={v.deck.id} rows={free} thumbs chip={false} pairs={pairs} combos={finish} />
              </RowGroup>
            )}
            {elsewhere.length > 0 && (
              <RowGroup
                title="In your other decks"
                count={elsewhere.length}
                help="Every copy you own is in another deck."
                aside={
                  <Link className="inline-flex min-h-11 items-center text-sm font-medium text-accent" href="/decks/shared">
                    Shared cards
                  </Link>
                }
              >
                <DeckRows deckId={v.deck.id} rows={elsewhere} thumbs pairs={pairs} combos={finish} />
              </RowGroup>
            )}
          </div>
        )}
        {toGet.length > 0 && (
          <div className="min-w-0">
            <RowGroup title="To buy or proxy" count={toGet.length} help={pv.hide ? undefined : "Cheapest printing for each."}>
              <DeckRows deckId={v.deck.id} rows={toGet} prices={pv} thumbs chip={false} pairs={pairs} combos={finish} />
            </RowGroup>
            <div className="mt-4">
              <BudgetUpgrades cards={toGet.map((c) => ({ oracleId: c.oracleId, name: c.name, priceUsd: c.priceUsd, score: c.score }))} pv={pv} />
            </div>
          </div>
        )}
      </div>
      <AverageCompare deckId={v.deck.id} />
      <DeckToast />
    </div>
  );
}
