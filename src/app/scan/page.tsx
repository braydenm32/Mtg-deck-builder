import type { Metadata } from "next";
import { desc, ne } from "drizzle-orm";
import { getDb } from "@/db/client";
import { decks } from "@/db/schema";
import { Scanner } from "@/components/scanner/Scanner";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";
import { knownLocations } from "@/lib/collection/locations";
import { loadScanCues } from "@/lib/collection/scan-needs";
import { getPriceView } from "@/lib/settings";

export const metadata: Metadata = { title: "Scan cards · MTG Deck Tutor" };

/**
 * `?into=deck:<id>` (a deck's "Scan cards into it") or `?into=wants` picks where scanned cards go;
 * `?loc=<box>` (a box's "Scan cards into this box") where they'll live.
 */
export default async function ScanPage({ searchParams }: { searchParams: Promise<{ into?: string; loc?: string }> }) {
  const db = await getDb();
  const [prices, deckList, places, cues, sp] = await Promise.all([
    getPriceView(),
    db.select({ id: decks.id, name: decks.name }).from(decks).where(ne(decks.status, "retired")).orderBy(desc(decks.updatedAt)),
    knownLocations(db),
    // What decks are missing and the want list asks for, so each scan can say so without asking the server.
    loadScanCues(db),
    searchParams,
  ]);
  const into = sp.into === "wants" || /^deck:\d+$/.test(sp.into ?? "") ? sp.into : undefined;
  const loc = typeof sp.loc === "string" && sp.loc.trim() ? sp.loc.trim().slice(0, PLACE_MAX_LENGTH) : undefined;
  return (
    <div className="space-y-3">
      {/* The top bar already says "Add cards", with this page as the "Scan" tab. */}
      <Scanner prices={prices} decks={deckList} initialInto={into} initialLocation={loc} places={places.map((p) => p.location)} cues={cues} />
    </div>
  );
}
