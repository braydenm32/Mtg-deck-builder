import Link from "next/link";
import { getDb } from "@/db/client";
import { ChevronIcon } from "@/components/decks/bits";
import { Badge } from "@/components/ui";
import { formatDate } from "@/lib/format";
import { refreshMilestones, shownMilestones, type MilestoneGroup } from "@/lib/milestones";

export const dynamic = "force-dynamic";

const GROUP: Record<MilestoneGroup, string> = { cards: "Cards", decks: "Decks", games: "Games" };

/**
 * Milestones: firsts and round numbers, as you reach them (src/lib/milestones.ts). The ones reached
 * come first, newest at the top with the day; the next few ahead sit quietly underneath.
 */
export default async function MilestonesPage() {
  const worked = await refreshMilestones(await getDb());
  const reached = shownMilestones(worked.reached);
  const { ahead } = worked;
  if (!reached.length) {
    return (
      <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">Nothing here yet</h2>
        <p className="text-sm text-muted">Your firsts show up here as you go: the first cards, the first deck, the first win.</p>
        <Link href="/collection/add" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
          Add cards
        </Link>
      </section>
    );
  }
  return (
    <div className="max-w-2xl space-y-6">
      <section aria-labelledby="reached-h" className="space-y-2">
        <div className="flex items-baseline justify-between gap-3 px-1">
          <h2 id="reached-h" className="text-lg font-semibold">
            Reached
          </h2>
          <span className="text-sm text-muted tabular-nums">{reached.length} so far</span>
        </div>
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
          {reached.map((m) => (
            <li key={m.id} className="flex min-h-14 items-center gap-3 px-3 py-2">
              <Badge tone="muted" className="w-14 justify-center">
                {GROUP[m.group]}
              </Badge>
              <span className="min-w-0 flex-1 font-medium leading-snug">{m.title}</span>
              <span className="shrink-0 text-right text-sm text-muted tabular-nums">{m.at ? formatDate(`${m.at}T12:00:00Z`) : "Before this list began"}</span>
            </li>
          ))}
        </ul>
      </section>

      {ahead.length > 0 && (
        <section aria-labelledby="ahead-h" className="space-y-2">
          <h2 id="ahead-h" className="px-1 text-lg font-semibold">
            Still ahead
          </h2>
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
            {ahead.map((m) => (
              <li key={m.id} className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 text-muted">{m.title}</span>
                <span className="shrink-0 text-muted tabular-nums">{m.left}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Link href="/collection/recap" className="flex min-h-14 items-center gap-3 rounded-2xl border border-line bg-panel px-4 py-2 hover:bg-(--panel-2)">
        <span className="min-w-0 flex-1">
          <span className="block font-medium">Recap</span>
          <span className="block text-sm text-muted">A month or a year in cards, to share as a picture</span>
        </span>
        <ChevronIcon />
      </Link>
    </div>
  );
}
