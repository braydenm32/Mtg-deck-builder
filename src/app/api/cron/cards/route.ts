import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { safeEqual } from "@/lib/auth";
import { newSets, releasedSince, scryfallSets } from "@/lib/cards/new-sets";
import { cardDataState, needsRefresh, refreshCardData } from "@/lib/cards/refresh";

export const dynamic = "force-dynamic";
// A card download takes a minute or two against the hosted database.
export const maxDuration = 300;

/**
 * GET /api/cron/cards: the daily card check, started by Vercel's scheduler (vercel.json), so new
 * sets arrive without opening the app. Downloads the card data when Scryfall lists a set whose
 * cards we don't have yet (its first previews), on a set's release day, or when the data is over a
 * week old; otherwise it only reads Scryfall's set list. Let through the lock like the price check
 * (see /api/cron/prices).
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const allowed = secret ? safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`) : (req.headers.get("user-agent") ?? "").startsWith("vercel-cron/");
  if (!allowed) return NextResponse.json({ error: "Not allowed" }, { status: 401 });
  const db = await getDb();
  const state = await cardDataState(db);
  if (!state.lastSync) return NextResponse.json({ skipped: "No card data yet: the first download starts from Today." });
  const lastSync = state.lastSync;
  const sets = await scryfallSets()
    .then(async (list) => ({ added: await newSets(db, list), released: releasedSince(list, lastSync) }))
    .catch((e) => {
      console.error("[cards] set check failed:", e);
      return { added: [], released: [] };
    });
  if (!sets.added.length && !sets.released.length && !needsRefresh(state)) return NextResponse.json({ skipped: "Up to date." });
  const result = await refreshCardData(db);
  return NextResponse.json({ newSets: sets.added.map((s) => s.name), released: sets.released.map((s) => s.name), ...result });
}
