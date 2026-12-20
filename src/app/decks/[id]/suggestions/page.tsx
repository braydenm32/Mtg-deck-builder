import { getDb } from "@/db/client";
import { getPriceView } from "@/lib/settings";
import { cachedDeckCombos } from "@/lib/spellbook/client";
import { UpgradesView } from "@/components/deck/UpgradesView";
import { loadDeck } from "../data";

export default async function DeckUpgrades({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const deckId = Number.parseInt(id, 10);
  // The deck's last Commander Spellbook answer (cache only), so a suggestion that would finish a combo says so.
  const [v, pv, combos] = await Promise.all([loadDeck(id), getPriceView(), Number.isFinite(deckId) ? getDb().then((db) => cachedDeckCombos(db, deckId)) : []]);
  return <UpgradesView v={v} pv={pv} combos={combos} />;
}
