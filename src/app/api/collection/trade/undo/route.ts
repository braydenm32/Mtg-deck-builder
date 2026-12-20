import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { undoTrade } from "@/lib/collection/trade-apply";
import { errorResponse } from "@/lib/errors";
import { once } from "@/lib/idempotency";

export const runtime = "nodejs";

/** POST /api/collection/trade/undo -> { gave, got }: the last trade put back, or 404 when there's none. */
export async function POST(req: Request) {
  try {
    const db = await getDb();
    return await once(req, db, async (claim) => {
      const r = await undoTrade(db, claim);
      return r ? NextResponse.json(r) : NextResponse.json({ error: "There's no trade to undo." }, { status: 404 });
    });
  } catch (e) {
    return errorResponse(e);
  }
}
