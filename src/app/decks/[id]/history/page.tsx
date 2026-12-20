import { getDb } from "@/db/client";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { RestoreVersion } from "@/components/deck/RestoreVersion";
import { Badge } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { listVersions, rowsHash, snapshotRows, type Version } from "@/lib/deck/history";
import { unkeptVersion } from "@/lib/deck/since-change";
import { loadDeck } from "../data";

export const dynamic = "force-dynamic";

const REASON: Record<Version["reason"], string | null> = { changes: null, "before-rebuild": "Before a rebuild", "before-restore": "Before a restore" };

const named = (c: { name: string; quantity: number }) => (c.quantity > 1 ? `${c.quantity} ${c.name}` : c.name);

/** "2 Sol Ring, Mana Crypt and 3 more", where "3 more" opens to the rest (a rebuild changes dozens). */
function Names({ list, max = 6 }: { list: { name: string; quantity: number }[]; max?: number }) {
  if (list.length <= max) return <>{list.map(named).join(", ")}</>;
  return (
    <details className="group inline">
      <summary className="inline cursor-pointer list-none">
        {list.slice(0, max).map(named).join(", ")}
        <span className="group-open:hidden">
          {" "}
          and <span className="font-medium text-accent">{list.length - max} more</span>
        </span>
      </summary>
      <span>, {list.slice(max).map(named).join(", ")}</span>
    </details>
  );
}

/**
 * The deck's history: each version kept (when it changed, and before every rebuild or restore),
 * what changed in the main deck, and Restore to put any of them back.
 */
export default async function DeckHistory({ params }: { params: Promise<{ id: string }> }) {
  const v = await loadDeck((await params).id);
  const db = await getDb();
  const current = snapshotRows(v.cards);
  const [kept, now] = await Promise.all([listVersions(db, v.deck.id, rowsHash(current)), unkeptVersion(db, v.deck.id, current)]);
  // A change not kept yet (just rebuilt) shows at the top, so its changes are there to see.
  const versions = now ? [now, ...kept] : kept;
  if (versions.length <= 1 && !versions.some((x) => !x.current)) {
    return (
      <div className="space-y-3">
        <p className="rounded-2xl border border-line bg-panel p-4 text-sm text-muted">
          No earlier versions yet. From now on, the deck is kept each time it changes and before every rebuild, so you can go back to any of them here.
        </p>
      </div>
    );
  }
  return (
    <div className="max-w-2xl space-y-3">
      <p className="px-1 text-sm text-muted">The deck is kept each time it changes (changes within an hour count as one) and before every rebuild. Restore puts the main deck and Maybe list back; your commander stays.</p>
      <ol className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
        {versions.map((x, i) => (
          <li key={x.id} className="flex items-start gap-3 py-3 pr-1 pl-4">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{formatDateTime(x.at)}</span>
                {x.current && <Badge tone="ok">Now</Badge>}
                {REASON[x.reason] && <Badge>{REASON[x.reason]}</Badge>}
              </p>
              <p className="text-[13px] text-muted tabular-nums">{x.cards} cards in the main deck</p>
              {x.added.length > 0 && (
                <div className="text-sm">
                  <span className="font-semibold text-ok">+{x.added.reduce((n, c) => n + c.quantity, 0)}</span> <Names list={x.added} />
                </div>
              )}
              {x.removed.length > 0 && (
                <div className="text-sm">
                  <span className="font-semibold text-danger">−{x.removed.reduce((n, c) => n + c.quantity, 0)}</span> <Names list={x.removed} />
                </div>
              )}
              {i === versions.length - 1 && <p className="text-[13px] text-muted">The first version kept.</p>}
            </div>
            {/* An empty version (older decks kept one before their first build) would only empty the deck. */}
            {!x.current && x.id > 0 && x.cards > 0 && <RestoreVersion deckId={v.deck.id} versionId={x.id} label={formatDateTime(x.at)} />}
          </li>
        ))}
      </ol>
      <DeckToast />
    </div>
  );
}
