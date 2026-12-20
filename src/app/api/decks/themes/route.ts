import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { cards } from "@/db/schema";
import { deckEdhrec, DEFAULT_TARGET_BRACKET } from "@/lib/deck/store";
import { warmBracketPage } from "@/lib/edhrec/client";
import { THEMES } from "@/lib/deck/themes";

export const runtime = "nodejs";

/**
 * GET /api/decks/themes?commander=<oracleId>[&partner=<oracleId>] -> { themes: [{ slug, label, count? }] }
 * EDHREC's themes for that commander (or pair) first (most decks first), then our built-in themes.
 */
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const oracleId = sp.get("commander");
  const partnerId = sp.get("partner");
  const db = await getDb();
  const out: { slug: string; label: string; count?: number }[] = [];
  if (oracleId) {
    const [[c], [p]] = await Promise.all([
      db.select({ name: cards.name }).from(cards).where(eq(cards.oracleId, oracleId)),
      partnerId ? db.select({ name: cards.name }).from(cards).where(eq(cards.oracleId, partnerId)) : Promise.resolve([]),
    ]);
    const edh = c ? await deckEdhrec(db, c.name, p?.name) : undefined;
    // The build that usually follows uses the commander's Bracket 3 page when it's cached by then.
    if (c) warmBracketPage(db, c.name, DEFAULT_TARGET_BRACKET, { partner: p?.name });
    for (const t of edh?.themes ?? []) out.push({ slug: t.slug, label: t.label, count: t.count });
  }
  for (const t of THEMES) if (!out.some((o) => o.slug === t.slug)) out.push({ slug: t.slug, label: t.label });
  return NextResponse.json({ themes: out });
}
