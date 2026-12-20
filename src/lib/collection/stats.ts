import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems } from "@/db/schema";
import { catalogCounts } from "@/lib/cards/name-cache";
import { lastSync } from "@/lib/cards/sync";

export async function dashboardStats(db: Db) {
  const [catalog, [owned], synced] = await Promise.all([
    catalogCounts(db),
    db
      .select({
        copies: sql<number>`COALESCE(SUM(${collectionItems.quantity}), 0)`,
        unique: sql<number>`COUNT(DISTINCT ${collectionItems.oracleId})`,
      })
      .from(collectionItems),
    lastSync(db),
  ]);
  return {
    /** Commander-legal paper cards known to the app (excludes tokens, art cards, digital-only cards). */
    cards: catalog.cards,
    printings: catalog.printings,
    ownedCopies: Number(owned.copies),
    ownedUnique: Number(owned.unique),
    lastSync: synced,
  };
}

/**
 * What Today needs before it draws: the catalogue's size, when the card data was loaded, and whether
 * you own any copies at all. The last is one row (dashboardStats' sums read the whole collection,
 * and Today has the full numbers from collectionTotals anyway).
 */
export async function todayStats(db: Db) {
  const [catalog, owned, synced] = await Promise.all([
    catalogCounts(db),
    db.select({ one: sql<number>`1` }).from(collectionItems).where(sql`${collectionItems.quantity} > 0`).limit(1),
    lastSync(db),
  ]);
  return { cards: catalog.cards, hasCopies: owned.length > 0, lastSync: synced };
}
