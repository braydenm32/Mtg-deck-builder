import Link from "next/link";
import { getDb } from "@/db/client";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { GameList, LogGameForm, RecordPanel } from "@/components/deck/GameLog";
import { TableStatsPanel } from "@/components/deck/GameSummary";
import { tableStats } from "@/lib/deck/table";
import { knownFriends } from "@/lib/deck/friends";
import { listGames, recordOf } from "@/lib/deck/games";
import { snapshotRows } from "@/lib/deck/history";
import { lastChange, recordWords, sinceChange } from "@/lib/deck/since-change";
import { formatDate } from "@/lib/format";
import { loadDeck } from "../data";

export const dynamic = "force-dynamic";

/** The deck's game log: log a game in a few taps, and see the record it adds up to. */
export default async function DeckGames({ params }: { params: Promise<{ id: string }> }) {
  const v = await loadDeck((await params).id);
  const db = await getDb();
  const [games, change, friends] = await Promise.all([listGames(db, { deckId: v.deck.id }), lastChange(db, v.deck.id, snapshotRows(v.cards)), knownFriends(db)]);
  // How the deck has done since its last change, when there were games before it too.
  const since = sinceChange(games, change);
  return (
    <div className="grid min-w-0 gap-4 min-[900px]:grid-cols-2 min-[900px]:items-start">
      <div className="min-w-0 space-y-4">
        <Link
          href={`/decks/${v.deck.id}/play`}
          className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-line bg-panel px-4 hover:bg-(--panel-2)"
        >
          <span>
            <span className="block font-semibold">Life counter</span>
            <span className="block text-sm text-muted">Count life and commander damage, then log the game in one tap.</span>
          </span>
          <span className="shrink-0 text-sm font-medium text-accent">Play</span>
        </Link>
        <LogGameForm deckId={v.deck.id} friends={friends} />
      </div>
      <div className="min-w-0 space-y-3">
        {games.length > 0 ? (
          <>
            <RecordPanel record={recordOf(games)} />
            {since && (
              <p className="px-1 text-sm text-muted">
                {since.record.played
                  ? `Since you changed ${since.change.cards} ${since.change.cards === 1 ? "card" : "cards"} on ${formatDate(since.change.at)}: ${recordWords(since.record)}.`
                  : `No games yet since you changed ${since.change.cards} ${since.change.cards === 1 ? "card" : "cards"} on ${formatDate(since.change.at)}.`}
              </p>
            )}
            <TableStatsPanel stats={tableStats(games)} />
            <GameList games={games} />
          </>
        ) : (
          <p className="rounded-2xl border border-line bg-panel p-4 text-sm text-muted">No games logged yet. Log each game after you play it, and this deck&rsquo;s record builds up here.</p>
        )}
      </div>
      <DeckToast />
    </div>
  );
}
