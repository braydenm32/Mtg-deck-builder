import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { cards } from "@/db/schema";

export const runtime = "nodejs";

/**
 * GET /api/cards/:oracleId/tags -> { roles, tags }: the deck jobs Scryfall's tagger gives the card
 * (ramp, draw, removal...) and its own oracle tags, as a second opinion beside the app's reading of
 * its rules text. Both null before the tags are downloaded. One row read.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ oracleId: string }> }) {
  const { oracleId } = await params;
  const [row] = await (await getDb()).select({ roles: cards.taggerRoles, tags: cards.otags }).from(cards).where(eq(cards.oracleId, oracleId));
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ roles: row.roles ?? null, tags: row.tags ?? null });
}
