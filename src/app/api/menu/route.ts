import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { menuDetails } from "@/lib/menu-details";

export const runtime = "nodejs";

/**
 * GET /api/menu?path=/decks/3/cards → { details: { "/decks/[id]/games": "5 wins of 12", … } }
 * The live lines for the More sheet of the page at `path` (src/lib/menu-details.ts). An entry that
 * isn't in the answer keeps its fixed line.
 */
export async function GET(req: Request) {
  const path = new URL(req.url).searchParams.get("path") ?? "";
  if (!path.startsWith("/") || path.length > 200) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  return NextResponse.json({ details: await menuDetails(await getDb(), path) });
}
