import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";

/**
 * Reprint watch, for the want list: a card you want that has a new printing coming (its set is
 * previewed: the card data has the printing, dated ahead) or out in the last few weeks, so waiting
 * (or looking again) may be cheaper. A first printing isn't a reprint and doesn't count, nor do
 * tokens and art cards. Read from the card data already held (the printings' oracle id index, only
 * for the cards asked about): nothing new is downloaded.
 */

/** A new printing counts as "just out" for this many days after its release. */
export const RECENT_DAYS = 30;
// Promos (prize and store cards) are left out too: they rarely change what a card costs.
const SIDE_TYPES = ["token", "memorabilia", "minigame", "alchemy", "vanguard", "promo"];

export type Reprint = { oracleId: string; setName: string; releasedAt: string; coming: boolean };

/** YYYY-MM-DD in Sydney time (APP_TIMEZONE), as the app's dates are. */
export function localDay(now: Date): string {
  return now.toLocaleDateString("en-CA", { timeZone: process.env.APP_TIMEZONE ?? "Australia/Sydney" });
}

export async function reprintNews(db: Db, oracleIds: string[], now = new Date()): Promise<Map<string, Reprint>> {
  const out = new Map<string, Reprint>();
  if (!oracleIds.length) return out;
  const today = localDay(now);
  const since = localDay(new Date(now.getTime() - RECENT_DAYS * 86_400_000));
  for (let i = 0; i < oracleIds.length; i += 400) {
    const ids = oracleIds.slice(i, i + 400);
    const rows = await db.all<{ oracle_id: string; set_name: string; released_at: string }>(sql`
      SELECT p.oracle_id, p.set_name, p.released_at FROM printings p
      WHERE p.oracle_id IN (${sql.join(
        ids.map((o) => sql`${o}`),
        sql`, `,
      )})
        AND p.released_at >= ${since}
        AND p.set_type NOT IN (${sql.join(
          SIDE_TYPES.map((t) => sql`${t}`),
          sql`, `,
        )})
        AND EXISTS (SELECT 1 FROM printings o WHERE o.oracle_id = p.oracle_id AND o.released_at < p.released_at)`);
    for (const r of rows) {
      const coming = r.released_at > today;
      const cur = out.get(r.oracle_id);
      // The next one coming wins; otherwise the newest out.
      const better = !cur || (coming && (!cur.coming || r.released_at < cur.releasedAt)) || (!coming && !cur.coming && r.released_at > cur.releasedAt);
      if (better) out.set(r.oracle_id, { oracleId: r.oracle_id, setName: r.set_name, releasedAt: r.released_at, coming });
    }
  }
  return out;
}

/** "5 Feb" (with the year only when it's further off than next year). */
export function shortDay(day: string, now = new Date()): string {
  const d = new Date(`${day}T00:00:00Z`);
  const year = d.getUTCFullYear();
  const thisYear = Number(localDay(now).slice(0, 4));
  return d.toLocaleDateString("en-AU", { timeZone: "UTC", day: "numeric", month: "short", ...(year > thisYear + 1 ? { year: "numeric" } : {}) });
}
