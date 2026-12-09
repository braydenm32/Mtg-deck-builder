import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { printingsByIds } from "@/lib/cards/lookup";
import { toScannerPrinting } from "@/scanner/server";

export const runtime = "nodejs";

const Body = z.object({ ids: z.array(z.string().regex(/^[0-9a-f-]{36}$/i)).min(1).max(60) });

/**
 * POST /api/scan/printings  { ids: [scryfall id, ...] }
 * -> { printings }: those printings as the scanner shows them, with prices. The phone recognises
 *    cards from its own card list, which has no prices; it asks for them here afterwards.
 */
export async function POST(req: Request) {
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: "Send { ids: [...] }" }, { status: 400 });
  const db = await getDb();
  const rows = await printingsByIds(db, body.data.ids.map((id) => id.toLowerCase()));
  return NextResponse.json({ printings: rows.map(toScannerPrinting) });
}
