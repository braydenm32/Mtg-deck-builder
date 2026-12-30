import Image from "next/image";
import Link from "next/link";
import { getDb } from "@/db/client";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { GameList } from "@/components/deck/GameLog";
import { ChevronIcon, PRIMARY, SECONDARY, joinAnd } from "@/components/decks/bits";
import { StartGame } from "@/components/decks/StartGame";
import { WhichDeck } from "@/components/decks/WhichDeck";
import { artCrop } from "@/components/deck/slots";
import { friendsOf } from "@/lib/deck/friends";
import { listGames, playLines, playParts, playTotal, playWords, type PlayLine } from "@/lib/deck/games";
import { listDecks } from "@/lib/deck/store";
import { formatDate } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Recent games shown here; the game log has them all. */
const RECENT = 5;
/** Games read for the Friends line (the same read as the recent games; Friends itself reads them all). */
const FOR_FRIENDS = 200;

/**
 * Play: everything for the table in one place. Start a game (the deck's life counter), log one you
 * already played, pack for tonight, and see each deck's record. The game log and the packing list
 * are this tab's pages.
 */
export default async function PlayPage() {
  const db = await getDb();
  const [all, lines, latest] = await Promise.all([listDecks(db), playLines(db), listGames(db, { limit: FOR_FRIENDS })]);
  const recent = latest.slice(0, RECENT);
  const friends = friendsOf(latest);
  // The decks you could take to a game: the one you played last first, then the rest as My decks orders them.
  const decks = all
    .filter((d) => d.status !== "retired")
    .map((d, i) => ({ d, i, line: lines.get(d.id) }))
    .sort((a, b) => (b.line?.lastPlayed ?? "").localeCompare(a.line?.lastPlayed ?? "") || a.i - b.i);
  const total = playTotal(lines.values());

  if (decks.length === 0) {
    return (
      <section className="mx-auto max-w-md space-y-4 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">No decks to play yet</h2>
        <p className="text-sm text-muted">Build a deck first. Then start a game here to count life, and log how it went.</p>
        <Link href="/decks/new" className={`${PRIMARY} min-h-12 rounded-xl px-5`}>
          New deck
        </Link>
      </section>
    );
  }

  return (
    <div className="max-w-2xl space-y-6">
      {/* One quiet line, and the screen's one main button. */}
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted tabular-nums">{total ?? "No games logged yet"}</p>
        <StartGame
          decks={decks.map(({ d, line }) => ({
            id: d.id,
            name: d.name,
            image: d.commanders[0]?.imageSmall ?? null,
            line: line ? playWords(line, formatDate) : "No games yet",
          }))}
        />
      </div>

      <section aria-labelledby="play-decks" className="space-y-2">
        <h2 id="play-decks" className="text-lg font-semibold">
          Your decks
        </h2>
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
          {decks.map(({ d, line }) => (
            <li key={d.id} className="flex min-h-16 items-center gap-3 p-3">
              <span className="relative aspect-[488/680] w-9 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
                {d.commanders[0]?.imageSmall && <Image src={d.commanders[0].imageSmall} alt="" fill sizes="36px" className="object-cover" />}
              </span>
              <Link href={`/decks/${d.id}/play`} className="min-w-0 flex-1">
                <span className="block truncate font-medium">{d.name}</span>
                <span className="block text-sm text-muted tabular-nums">{line ? <Record line={line} /> : "No games yet"}</span>
              </Link>
              <Link href={`/decks/${d.id}/games`} className={SECONDARY} aria-label={`Log a game with ${d.name}`}>
                Log a game
              </Link>
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted">Tap a deck to open its life counter. Log a game adds one you&rsquo;ve already played.</p>
      </section>

      <section aria-labelledby="play-tonight" className="space-y-2">
        <h2 id="play-tonight" className="text-lg font-semibold">
          Tonight
        </h2>
        <WhichDeck
          decks={decks.map(({ d, line }) => ({
            id: d.id,
            status: d.status,
            lastPlayed: line?.lastPlayed,
            name: d.name,
            art: artCrop(d.commanders[0]?.imageNormal),
            line: line ? playWords(line, formatDate) : "Not played yet",
          }))}
        />
        <Link href="/decks/game-night" className="flex min-h-16 items-center gap-3 rounded-xl border border-line bg-panel p-3 hover:bg-background">
          <span className="min-w-0 flex-1">
            <span className="block font-medium">Game night</span>
            <span className="block text-sm text-muted">Pick the decks you&rsquo;re taking and see what to pack.</span>
          </span>
          <ChevronIcon />
        </Link>
        <Link href="/decks/friends" className="flex min-h-16 items-center gap-3 rounded-xl border border-line bg-panel p-3 hover:bg-background">
          <span className="min-w-0 flex-1">
            <span className="block font-medium">Friends</span>
            <span className="block truncate text-sm text-muted">
              {friends.length
                ? friends.length > 3
                  ? `${friends.slice(0, 3).map((f) => f.name).join(", ")} and ${friends.length - 3} more`
                  : joinAnd(friends.map((f) => f.name))
                : "Who you play with, what they play and your record against them."}
            </span>
          </span>
          <ChevronIcon />
        </Link>
      </section>

      {recent.length > 0 && (
        <section aria-labelledby="play-recent" className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <h2 id="play-recent" className="text-lg font-semibold">
              Recent games
            </h2>
            <Link href="/decks/games" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
              Game log
              <ChevronIcon />
            </Link>
          </div>
          <GameList games={recent} showDeck />
        </section>
      )}
      <DeckToast />
    </div>
  );
}

/** A deck's record: one line with room to spare, two (record, then when) on a narrow phone. */
function Record({ line }: { line: PlayLine }) {
  const [record, played] = playParts(line, formatDate);
  return (
    <>
      <span className="block sm:inline">{record}</span>
      {played && (
        <>
          <span className="hidden sm:inline"> · </span>
          <span className="block sm:inline">{played}</span>
        </>
      )}
    </>
  );
}
