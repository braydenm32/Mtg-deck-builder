import { after, NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { cardDataState, lockCardData, refreshCardData } from "@/lib/cards/refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The download carries on after the reply (see `after` below); on Vercel this is how long it may run.
// Each run stops itself well before this (RUN_BUDGET_MS) and the next one carries on.
export const maxDuration = 300;

/** GET /api/cards/sync -> { lastSync?, runningSince?, error?, progress?, paused? } */
export async function GET() {
  const db = await getDb();
  return NextResponse.json(await cardDataState(db));
}

/**
 * POST /api/cards/sync[?force=1] -> 202 { started: true }, or 409 when a download is already running.
 * Starts (or carries on) downloading Scryfall's card data and replies straight away; poll GET to see
 * how far it's got. The lock is taken before the reply, so the first poll already sees it running.
 */
export async function POST(req: Request) {
  const db = await getDb();
  const state = await cardDataState(db);
  // (A local database's download holds the write lock, so taking ours there can fail as busy: same answer.)
  if (state.runningSince || !(await lockCardData(db).catch(() => false))) return NextResponse.json({ started: false, ...state }, { status: 409 });
  const force = new URL(req.url).searchParams.get("force") === "1";
  after(() => refreshCardData(db, { force, locked: true }));
  return NextResponse.json({ started: true }, { status: 202 });
}
