import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { tagSearch } from "@/lib/cards/oracle-tags";

export const runtime = "nodejs";

/**
 * GET /api/cards/otag?tag=removal&identity=BG -> { tag: { slug, label } | null, cards: [{ oracleId, name, typeLine }] }:
 * cards with Scryfall's oracle tag (or a narrower one) that fit those colours, yours first (otag: when
 * adding a card to a deck). `tag` null: there's no such tag, or the tags haven't been downloaded yet.
 */
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const identity = (sp.get("identity") ?? "").toUpperCase().replace(/[^WUBRG]/g, "");
  const found = await tagSearch(await getDb(), sp.get("tag") ?? "", identity);
  return NextResponse.json({ tag: found.tag ?? null, cards: found.cards });
}
