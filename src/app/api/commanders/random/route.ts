import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { randomCommander } from "@/lib/deck/random-commander";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/commanders/random?not=<card id>: one of the commanders you own, at random, leaning
 * towards the ones with no deck yet ({ commander }, null when you own none). `not` is the one just
 * shown, so the next deal is a different one.
 */
export async function GET(req: Request) {
  const not = new URL(req.url).searchParams.get("not") ?? undefined;
  return NextResponse.json({ commander: await randomCommander(await getDb(), { not }) }, { headers: { "Cache-Control": "private, no-store" } });
}
