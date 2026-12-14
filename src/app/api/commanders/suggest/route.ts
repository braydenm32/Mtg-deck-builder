import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { commandersForLook } from "@/lib/aesthetic/commanders";
import { lookFromParams } from "@/lib/aesthetic/params";
import { hasAesthetic, type Aesthetic } from "@/lib/aesthetic/settings";
import { parseColors } from "@/lib/cards/normalize";
import { suggestCommanders } from "@/lib/deck/suggest";
import { MAX_SUGGESTIONS, SUGGESTION_PAGE } from "@/lib/deck/suggest-limits";
import { getVibe } from "@/lib/vibes/store";

export const runtime = "nodejs";

/**
 * GET /api/commanders/suggest?theme=aristocrats&colors=BR -> { owned: [...], popular: [...], more: { owned, popular } }
 * Needs a theme, colours (exact colour identity; "C" for colourless), or both.
 * More on Find a commander adds `list=owned|popular&limit=24`: that list alone, that long (at most 120).
 * A look as well (`look`, `tag`, `vibe`: src/lib/aesthetic/params.ts) keeps commanders that suit the
 * theme and the look; `popular` then holds the others that do.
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
  const db = await getDb();

  const parsed = lookFromParams({ look: sp.getAll("look"), tag: sp.getAll("tag"), vibe: sp.get("vibe") ?? undefined });
  const vibe = parsed.vibeId ? await getVibe(db, parsed.vibeId) : undefined;
  const look: Aesthetic = { looks: parsed.looks, tags: parsed.tags, ...(vibe ? { vibe: { id: vibe.id, name: vibe.name } } : {}) };
  if (theme && hasAesthetic(look)) {
    const r = await commandersForLook(db, look, { theme, colors, limit });
    return NextResponse.json({ owned: r.owned, popular: r.others, more: { owned: r.moreOwned, popular: r.moreOthers } });
  }
  return NextResponse.json(await suggestCommanders(db, theme, only ? { colors, only, [only === "owned" ? "ownedLimit" : "popularLimit"]: limit } : { colors, limit }));
}
