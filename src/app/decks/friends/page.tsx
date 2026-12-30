import Link from "next/link";
import { getDb } from "@/db/client";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { GameList } from "@/components/deck/GameLog";
import { ChevronIcon } from "@/components/decks/bits";
import { RenameFriend } from "@/components/decks/RenameFriend";
import { friendLine, friendsOf, gamesWith } from "@/lib/deck/friends";
import { listGames } from "@/lib/deck/games";
import { winsOf } from "@/lib/deck/table";
import { formatDate } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Games listed on a friend's page; their numbers count every game. */
const LISTED = 50;

const pct = (wins: number, played: number) => (played ? `${Math.round((wins / played) * 100)}%` : "—");

/**
 * Friends: the people you've named at the table, the ones you play most first. ?who= opens one of
 * them: your record with them across the table, the commanders they've played with how you did
 * against each, and the games you've shared. A friend is a name in your games (src/lib/deck/friends.ts),
 * so there's nothing to set up: name someone when you log a game and they're here.
 */
export default async function FriendsPage({ searchParams }: { searchParams: Promise<{ who?: string }> }) {
  const who = (await searchParams).who?.trim();
  const all = await listGames(await getDb(), { limit: 5000 });
  const friends = friendsOf(all);

  if (!friends.length) {
    return (
      <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">No one here yet</h2>
        <p className="text-sm text-muted">
          When you log a game, say who was at the table. Each person then gets a page here with the commanders they play and your record against them.
        </p>
        <Link href="/decks/play" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
          Play
        </Link>
      </section>
    );
  }

  if (who) {
    const friend = friends.find((f) => f.name.toLowerCase() === who.toLowerCase());
    if (!friend) {
      return (
        <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
          <h2 className="text-xl font-semibold">No games with {who}</h2>
          <p className="text-sm text-muted">Nobody by that name is in your game log.</p>
          <Link href="/decks/friends" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
            All friends
          </Link>
        </section>
      );
    }
    const games = gamesWith(all, friend.name);
    return (
      <div className="max-w-2xl space-y-5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate font-[family-name:var(--font-sora)] text-2xl font-bold">{friend.name}</h2>
            <p className="text-sm text-muted">Last played {formatDate(friend.last)}</p>
          </div>
          <RenameFriend name={friend.name} others={friends.filter((f) => f !== friend).map((f) => f.name)} />
        </div>

        <section aria-label={`Your record with ${friend.name} at the table`} className="rounded-2xl border border-line bg-panel p-4">
          <dl className="grid grid-cols-3 gap-3">
            {[
              ["Games together", String(friend.played)],
              ["You won", String(friend.wins)],
              ["Your win rate", pct(friend.wins, friend.played)],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="text-2xl font-bold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </section>

        {friend.commanders.length > 0 && (
          <section aria-labelledby="friend-commanders" className="space-y-2">
            <h3 id="friend-commanders" className="px-1 text-lg font-semibold">
              What {friend.name} plays
            </h3>
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
              {friend.commanders.map((c) => (
                <li key={c.name} className="flex min-h-12 items-center justify-between gap-3 px-4 py-2">
                  <span className="min-w-0 truncate font-medium">{c.name}</span>
                  <span className="shrink-0 text-sm text-muted tabular-nums">you: {winsOf(c)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-labelledby="friend-games" className="space-y-2">
          <h3 id="friend-games" className="px-1 text-lg font-semibold">
            Games together
          </h3>
          <GameList games={games.slice(0, LISTED)} showDeck />
        </section>
        <Link href="/decks/friends" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
          All friends
          <ChevronIcon />
        </Link>
        <DeckToast />
      </div>
    );
  }

  return (
    <div className="max-w-2xl space-y-3">
      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
        {friends.map((f) => (
          <li key={f.name}>
            <Link href={`/decks/friends?who=${encodeURIComponent(f.name)}`} className="flex min-h-16 items-center gap-3 p-3 hover:bg-background">
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate font-medium">{f.name}</span>
                  <span className="shrink-0 text-sm text-muted">{formatDate(f.last)}</span>
                </span>
                <span className="block text-sm text-muted tabular-nums">{friendLine(f)}</span>
                {f.commanders[0] && <span className="block truncate text-sm text-muted">Plays {f.commanders[0].name}</span>}
              </span>
              <ChevronIcon />
            </Link>
          </li>
        ))}
      </ul>
      <p className="px-1 text-sm text-muted">Anyone you name when you log a game, or on the life counter, shows up here.</p>
    </div>
  );
}
