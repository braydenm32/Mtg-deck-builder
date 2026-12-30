import Link from "next/link";
import { getDb } from "@/db/client";
import { ArtGuessGame } from "@/components/collection/ArtGuessGame";
import { artGuess } from "@/lib/collection/guess";
import { localDay } from "@/lib/collection/reprints";
import { formatDate } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Rounds past the day's own card (?n=): plenty for an evening, and a made-up address can't ask for more. */
const ROUNDS = 200;

/**
 * Name the card: one of your own cards a day, from its art alone (src/lib/collection/guess.ts).
 * ?n=1 and up are further rounds for playing on; only the day's card counts.
 */
export default async function GuessPage({ searchParams }: { searchParams: Promise<{ n?: string }> }) {
  const asked = Number.parseInt((await searchParams).n ?? "0", 10);
  const round = Number.isFinite(asked) ? Math.min(ROUNDS, Math.max(0, asked)) : 0;
  const day = localDay(new Date());
  const guess = await artGuess(await getDb(), day, round);
  if (!guess) {
    return (
      <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">Not enough cards yet</h2>
        <p className="text-sm text-muted">Once a few cards with pictures are in your collection, one of them shows up here each day as its art alone, for you to name.</p>
        <Link href="/collection/add" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
          Add cards
        </Link>
      </section>
    );
  }
  return <ArtGuessGame key={`${guess.day}-${guess.round}`} guess={guess} dayLabel={formatDate(day)} />;
}
