import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { safeEqual } from "@/lib/auth";
import { cardDataState, needsRefresh, refreshCardData } from "@/lib/cards/refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/cron/cards: once a day, Vercel's scheduler (vercel.json) refreshes card data that's over a
 * week old, or carries on a download that stopped part way, so it finishes without the app being
 * open. Let through the lock like /api/cron/prices: CRON_SECRET when set, else Vercel's scheduler.
 * All it can do is start a download that's due anyway, and it shows no data.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const allowed = secret ? safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`) : (req.headers.get("user-agent") ?? "").startsWith("vercel-cron/");
  if (!allowed) return NextResponse.json({ error: "Not allowed" }, { status: 401 });
  const db = await getDb();
  const state = await cardDataState(db);
  if (!state.lastSync || !needsRefresh(state)) return NextResponse.json({ skipped: state.lastSync ? "Card data is current." : "No card data yet." });
  return NextResponse.json(await refreshCardData(db));
}
