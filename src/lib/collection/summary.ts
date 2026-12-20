import type { Db } from "@/db/client";
import { meta } from "@/db/schema";
import { inBackground } from "@/lib/background";
import { readMeta } from "@/lib/meta";
import { COLLECTION_VERSION, NO_VERSION } from "@/lib/versions";
import { collectionTotals, type CollectionFilters, type CollectionTotals } from "./query";

/**
 * The whole collection's totals (collectionTotals with no filters), kept in `meta` with the
 * collection's version: Today and the Collection page read one row instead of every stack, until
 * a stack, a card name or a price changes. The version is moved by the database's own triggers
 * (drizzle/0025_versions.sql) on every such write, whichever code made it, so a kept summary is
 * never used once it could be out of date.
 */
const KEY = "collection:summary";
/** Bump when CollectionTotals changes shape, so summaries kept before are worked out again. */
const FORMAT = 1;

type Kept = { version: string; format: number; totals: CollectionTotals };

export async function wholeCollectionTotals(db: Db): Promise<CollectionTotals> {
  // The version is read before the totals are worked out: totals kept under it are never older than it.
  const [version = NO_VERSION, kept] = await Promise.all([readMeta(db, COLLECTION_VERSION), readMeta(db, KEY)]);
  if (kept) {
    try {
      const k = JSON.parse(kept) as Kept;
      if (k.version === version && k.format === FORMAT) return k.totals;
    } catch {
      // Work it out again.
    }
  }
  const totals = await collectionTotals(db);
  const value = JSON.stringify({ version, format: FORMAT, totals } satisfies Kept);
  const save = db.insert(meta).values({ key: KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  // Kept after the response where there is one; the page doesn't wait for it.
  if (!inBackground(save)) await save;
  return totals;
}

/** Filters that narrow what a view shows (sorting, grouping and paging don't). */
export function narrows(f: CollectionFilters): boolean {
  return Boolean(f.q || f.ci || f.type || f.rarity || f.set || f.commander || f.loc || f.nohome || f.batch || f.scanned);
}

/** The totals for a view of the collection: the kept summary when it's the whole collection. */
export function viewTotals(db: Db, f: CollectionFilters): Promise<CollectionTotals> {
  return narrows(f) ? collectionTotals(db, f) : wholeCollectionTotals(db);
}
