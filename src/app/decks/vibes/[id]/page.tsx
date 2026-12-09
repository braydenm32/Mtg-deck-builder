import { notFound } from "next/navigation";
import { getDb } from "@/db/client";
import { decks } from "@/db/schema";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { VibeTuner } from "@/components/deck/Vibes";
import type { BuildSettings } from "@/lib/deck/status";
import { getVibe, vibeArt } from "@/lib/vibes/store";

export const dynamic = "force-dynamic";

/** One vibe: the card art most in it, with thumbs up and down to tune it. */
export default async function VibePage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number.parseInt((await params).id, 10);
  const db = await getDb();
  const v = Number.isFinite(id) ? await getVibe(db, id) : undefined;
  if (!v) notFound();
  const [first, deckRows] = await Promise.all([vibeArt(db, v, { limit: 24 }), db.select({ id: decks.id, name: decks.name, settings: decks.settings }).from(decks)]);
  const using = deckRows.filter((d) => (d.settings as BuildSettings | null)?.aesthetic?.vibe?.id === v.id).map((d) => ({ id: d.id, name: d.name }));
  return (
    <div className="max-w-5xl">
      <VibeTuner
        key={`${v.id}:${v.phrase}`}
        vibe={{ id: v.id, name: v.name, phrase: v.phrase, likes: v.likes.length, dislikes: v.dislikes.length }}
        initial={first.art}
        total={first.total}
        hasIndex={first.index}
        decks={using}
      />
      <DeckToast />
    </div>
  );
}
