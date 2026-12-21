import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { fromScheduler } from "@/lib/cron";
import { priceState, pricesDue, refreshPrices } from "@/lib/prices/daily";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/cron/prices: the daily price check, started by Vercel's scheduler (vercel.json), so price
 * alerts go off even on a day you don't open the app. The lock lets it through (middleware.ts), and
 * only the scheduler's key gets in (fromScheduler, src/lib/cron.ts). All it can do is start a price
 * check that runs at most once a day, and it shows no data.
 */
export async function GET(req: Request) {
  if (!fromScheduler(req)) return NextResponse.json({ error: "Not allowed" }, { status: 401 });
  const db = await getDb();
  if (!pricesDue(await priceState(db))) return NextResponse.json({ skipped: "Checked recently." });
  return NextResponse.json(await refreshPrices(db, { budgetMs: 45_000 }));
}
