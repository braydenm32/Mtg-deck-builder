import { after } from "next/server";
import { LookView } from "@/components/deck/LookView";
import { getDb } from "@/db/client";
import { lookReport } from "@/lib/aesthetic/report";
import { refreshCardData } from "@/lib/cards/refresh";
import { getPriceView } from "@/lib/settings";
import { loadDeck } from "../data";

/** The deck's look: build around full art, borderless, an artist... on top of its theme (Brayden, 2026-12-09). */
export default async function DeckLook({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [v, pv] = await Promise.all([loadDeck(id), getPriceView()]);
  const db = await getDb();
  const report = await lookReport(db, v);
  // Card data from before printings kept their looks: download it again (after the page has gone out).
  if (report.outdated) after(() => refreshCardData(db));
  return <LookView deckId={v.deck.id} report={report} pv={pv} />;
}
