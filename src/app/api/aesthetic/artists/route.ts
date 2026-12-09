import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { ownedArtists } from "@/lib/aesthetic/data";

export const runtime = "nodejs";

/** GET /api/aesthetic/artists: artists of the printings you own, most copies first (for "Art by …"). */
export async function GET() {
  return NextResponse.json({ artists: await ownedArtists(await getDb()) });
}
