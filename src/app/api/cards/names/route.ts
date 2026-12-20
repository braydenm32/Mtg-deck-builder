import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { cardList, cardListTag } from "@/lib/cards/card-list";
import { cardNameRows, cardsVersion } from "@/lib/cards/name-cache";

export const runtime = "nodejs";

/**
 * GET /api/cards/names -> { cards: CardListRow[] }, every card you can put in a deck, most popular
 * first: the device keeps it (src/lib/offline/card-index.ts) so adding a card searches instantly and
 * works offline. Its tag is the card data's version, so the daily check (If-None-Match) costs one
 * small read and a 304, even on a server that hasn't loaded the names. Built from the name cache the
 * search already holds.
 */
export async function GET(req: Request) {
  const db = await getDb();
  const etag = cardListTag(await cardsVersion(db));
  const headers = { etag, "cache-control": "private, no-cache" };
  if (req.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers });
  const { body } = cardList(await cardNameRows(db));
  return new NextResponse(body, { headers: { ...headers, "content-type": "application/json" } });
}
