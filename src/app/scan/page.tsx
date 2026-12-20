import type { Metadata } from "next";
import { desc, ne } from "drizzle-orm";
import { getDb } from "@/db/client";
import { decks } from "@/db/schema";
import { Scanner } from "@/components/scanner/Scanner";
import { knownLocations } from "@/lib/collection/locations";
import { getPriceView } from "@/lib/settings";

export const metadata: Metadata = { title: "Scan cards · MTG Deck Tutor" };

/** `?into=deck:<id>` (a deck's "Scan cards into it") or `?into=wants` picks where scanned cards go. */
export default async function ScanPage({ searchParams }: { searchParams: Promise<{ into?: string }> }) {
  const db = await getDb();
  const [prices, deckList, places, sp] = await Promise.all([
    getPriceView(),
    db.select({ id: decks.id, name: decks.name }).from(decks).where(ne(decks.status, "retired")).orderBy(desc(decks.updatedAt)),
    knownLocations(db),
    searchParams,
  ]);
  const into = sp.into === "wants" || /^deck:\d+$/.test(sp.into ?? "") ? sp.into : undefined;
  return (
    <div className="space-y-3">
      {/* The top bar already says "Add cards", with this page as the "Scan" tab. */}
      <Scanner prices={prices} decks={deckList} initialInto={into} places={places.map((p) => p.location)} />
    </div>
  );
}
