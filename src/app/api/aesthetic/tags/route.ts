import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { artTagCatalog, searchCatalog } from "@/lib/aesthetic/art-tags";

export const runtime = "nodejs";

/**
 * GET /api/aesthetic/tags?q=vamp: Scryfall art tags matching what you typed (what card pictures
 * show), most pictures first. Without q, the most common ones. `loaded` is false until the art
 * tags have been downloaded with the card data.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const list = await artTagCatalog(await getDb());
  return NextResponse.json({
    loaded: list.length > 0,
    tags: searchCatalog(list, q.slice(0, 60), 12).map(([slug, label, pictures]) => ({ slug, label, pictures })),
  });
}
