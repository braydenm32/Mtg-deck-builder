import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { safeEqual } from "@/lib/auth";
import { newSets, releasedSince, scryfallSets } from "@/lib/cards/new-sets";
import { checkFormatLists } from "@/lib/cards/format-lists";
import { cardDataState, needsRefresh, refreshCardData } from "@/lib/cards/refresh";
import { noteFormatChanges, refreshSetDigest } from "@/lib/today/news";

export const dynamic = "force-dynamic";
// One run of the card download (a hosted download may take several; see refreshCardData).
export const maxDuration = 300;

/**
 * GET /api/cron/cards: the daily card check, started by Vercel's scheduler (vercel.json), so new
 * sets arrive without opening the app. Downloads the card data when Scryfall lists a set whose
 * cards we don't have yet (its first previews), on a set's release day, or when the data is over a
 * week old; otherwise it only reads Scryfall's set list. vercel.json calls it three times a night
 * (23:00, 01:00, 03:00 UTC; Hobby runs each within its hour), so a download that needs more than one
 * run carries on and finishes the same night; the later calls cost one small request otherwise. Let
 * through the lock like the price check (see /api/cron/prices).
 *
 * It also checks the Commander banned list and Game Changers every day (src/lib/cards/format-lists.ts),
 * a few small requests, so a change Wizards announces shows up the next morning rather than with the
 * weekly download.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const allowed = secret ? safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`) : (req.headers.get("user-agent") ?? "").startsWith("vercel-cron/");
  if (!allowed) return NextResponse.json({ error: "Not allowed" }, { status: 401 });
  const db = await getDb();
  const state = await cardDataState(db);
  if (!state.lastSync) return NextResponse.json({ skipped: "No card data yet: the first download starts from Today." });
  const lastSync = state.lastSync;
  const lists = await checkFormatLists(db).catch((e) => {
    console.error("[cards] banned list and Game Changer check failed:", e);
    return { error: String(e instanceof Error ? e.message : e) };
  });
  const formatLists = "changed" in lists ? { formatLists: lists.changed.map((c) => c.name) } : {};
  // Changes that touch your cards go on Today (src/lib/today/news.ts).
  if ("changed" in lists) await noteFormatChanges(db, lists.changed).catch((e) => console.error("[cards] format news failed:", e));
  const sets = await scryfallSets()
    .then(async (list) => ({ list, added: await newSets(db, list), released: releasedSince(list, lastSync) }))
    .catch((e) => {
      console.error("[cards] set check failed:", e);
      return { list: undefined, added: [], released: [] };
    });
  if (!sets.added.length && !sets.released.length && !needsRefresh(state)) {
    // The card data is in: the newest set's cards your decks would want, for Today (only when the data changed).
    if (sets.list) await refreshSetDigest(db, sets.list).catch((e) => console.error("[cards] new-set news failed:", e));
    return NextResponse.json({ skipped: "Up to date.", ...formatLists });
  }
  const result = await refreshCardData(db);
  return NextResponse.json({ newSets: sets.added.map((s) => s.name), released: sets.released.map((s) => s.name), ...formatLists, ...result });
}
