import Link from "next/link";
import { getDb } from "@/db/client";
import { decks } from "@/db/schema";
import { NewVibeForm } from "@/components/deck/Vibes";
import { fmt } from "@/components/decks/bits";
import type { BuildSettings } from "@/lib/deck/status";
import { listVibes } from "@/lib/vibes/store";

export const dynamic = "force-dynamic";

/** Vibes: how card art should feel ("sexy", "cozy tavern"), saved to build any deck's look around. */
export default async function VibesPage() {
  const db = await getDb();
  const [list, deckRows] = await Promise.all([listVibes(db), db.select({ settings: decks.settings }).from(decks)]);
  const used = new Map<number, number>();
  for (const d of deckRows) {
    const id = (d.settings as BuildSettings | null)?.aesthetic?.vibe?.id;
    if (id) used.set(id, (used.get(id) ?? 0) + 1);
  }
  return (
    <div className="max-w-2xl space-y-4">
      <p className="px-1 text-sm text-muted">
        A vibe is any aesthetic: how card art should feel or what it shows. Every card’s artwork is scored against it, so a deck’s look can lean towards it on top of its theme: gothic Vampires,
        cute Dragons, cosmic Eldrazi.
      </p>
      {list.length > 0 && (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
          {list.map((v) => (
            <li key={v.id}>
              <Link href={`/decks/vibes/${v.id}`} className="flex min-h-16 items-center gap-3 px-4 py-2.5 hover:bg-(--panel-2)">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{v.name}</span>
                  <span className="block truncate text-xs text-muted">
                    {v.likes.length + v.dislikes.length ? `${fmt(v.likes.length)} yes, ${fmt(v.dislikes.length)} no` : "Not tuned yet"}
                    {used.get(v.id) ? ` · in ${used.get(v.id)} ${used.get(v.id) === 1 ? "deck" : "decks"}` : ""}
                  </span>
                </span>
                <span className="text-muted" aria-hidden>
                  ›
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <NewVibeForm saved={list.map((v) => v.name)} />
    </div>
  );
}
