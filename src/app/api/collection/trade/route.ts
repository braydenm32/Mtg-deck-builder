import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { completeTrade, tradeStacks } from "@/lib/collection/trade-apply";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";
import { errorResponse } from "@/lib/errors";
import { once } from "@/lib/idempotency";

export const runtime = "nodejs";

const trade = z.object({
  give: z.array(z.object({ itemId: z.number().int().positive(), quantity: z.number().int().min(1).max(1000) })).max(200),
  get: z.array(z.object({ oracleId: z.string().min(1).max(64), quantity: z.number().int().min(1).max(1000), finish: z.enum(["nonfoil", "foil", "etched"]).optional() })).max(200),
  location: z.string().max(PLACE_MAX_LENGTH).default(""),
  note: z.string().max(200).optional(),
});

/** GET /api/collection/trade?cards=<oracle id>,… -> { stacks }: your copies of those cards, best to give first. */
export async function GET(req: Request) {
  const ids = (new URL(req.url).searchParams.get("cards") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 200);
  return NextResponse.json({ stacks: await tradeStacks(await getDb(), ids) });
}

/**
 * POST /api/collection/trade { give: [{ itemId, quantity }], get: [{ oracleId, quantity }], location, note? }
 * Makes the trade: copies out, copies in, one batch (src/lib/collection/trade-apply.ts).
 * -> { gave, got, decks, wanted }. Sent again with the same Idempotency-Key, it answers as before.
 */
export async function POST(req: Request) {
  const parsed = trade.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  try {
    const db = await getDb();
    return await once(req, db, async (claim) => NextResponse.json(await completeTrade(db, parsed.data, claim)));
  } catch (e) {
    return errorResponse(e);
  }
}
