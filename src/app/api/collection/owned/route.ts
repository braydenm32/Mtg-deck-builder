import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { ownedSummary } from "@/lib/deck/store";
import { ownedTag } from "@/lib/versions";

export const runtime = "nodejs";

/**
 * GET /api/collection/owned -> { decks, cards }: how many copies you own of each card and which of your
 * Building and Built decks hold them (see ownedSummary). The device keeps it so a card added to a deck
 * offline shows whether you have a copy for it (src/lib/offline/owned.ts). Its tag comes from the data
 * versions (ownedTag), so an unchanged answer is a 304 after one small read.
 */
export async function GET(req: Request) {
  const db = await getDb();
  const etag = await ownedTag(db);
  const headers = { etag, "cache-control": "private, no-cache" };
  if (req.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers });
  const body = JSON.stringify(await ownedSummary(db));
  return new NextResponse(body, { headers: { ...headers, "content-type": "application/json" } });
}
