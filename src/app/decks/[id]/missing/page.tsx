import { getDb } from "@/db/client";
import { reprintNews, shortDay } from "@/lib/collection/reprints";
import { getPriceView } from "@/lib/settings";
import { MissingView } from "@/components/deck/MissingView";
import { loadDeck } from "../data";

export default async function DeckMissing({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [v, pv, db] = await Promise.all([loadDeck(id), getPriceView(), getDb()]);
  // Cards to buy with a reprint due or just out, as the want list marks them (a few indexed reads).
  const toBuy = [...new Set([...v.commanderSlots, ...v.cards.filter((c) => c.board === "main")].filter((c) => c.state === "not-owned").map((c) => c.oracleId))];
  const news = await reprintNews(db, toBuy);
  const reprints = new Map([...news].map(([oracleId, r]) => [oracleId, { text: r.coming ? `Reprint due ${shortDay(r.releasedAt)}` : `Reprinted ${shortDay(r.releasedAt)}`, title: r.setName }]));
  return <MissingView v={v} pv={pv} reprints={reprints} />;
}
