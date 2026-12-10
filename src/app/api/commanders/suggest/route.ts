import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { parseColors } from "@/lib/cards/normalize";
import { suggestCommanders } from "@/lib/deck/suggest";
import { MAX_SUGGESTIONS, SUGGESTION_PAGE } from "@/lib/deck/suggest-limits";

export const runtime = "nodejs";

/**
 * GET /api/commanders/suggest?theme=aristocrats&colors=BR -> { owned: [...], popular: [...], more: { owned, popular } }
 * Needs a theme, colours (exact colour identity; "C" for colourless), or both.
 * More on Find a commander adds `list=owned|popular&limit=24`: that list alone, that long (at most 120).
 */
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const theme = sp.get("theme") || undefined;
  const colors = parseColors(sp.get("colors"));
  if (!theme && colors === undefined) return NextResponse.json({ error: "theme or colors is required" }, { status: 400 });
  const list = sp.get("list");
  const only = list === "owned" || list === "popular" ? list : undefined;
  const asked = Number(sp.get("limit"));
  const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_SUGGESTIONS) : SUGGESTION_PAGE;
  return NextResponse.json(
    await suggestCommanders(await getDb(), theme, only ? { colors, only, [only === "owned" ? "ownedLimit" : "popularLimit"]: limit } : { colors, limit }),
  );
}
