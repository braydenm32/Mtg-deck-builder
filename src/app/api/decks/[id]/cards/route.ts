import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { addDeckCardSchema } from "@/lib/deck/schemas";
import { addDeckCard } from "@/lib/deck/store";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

/**
 * POST /api/decks/:id/cards { oracleId, board?, acquire? } - hand-added cards are locked. Answers
 * { rowId, before, wasCut } so the device can undo the add once it's sent (inverseEdit in deck-edits.ts).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number.parseInt((await params).id, 10);
  const parsed = addDeckCardSchema.safeParse(await req.json().catch(() => null));
  if (!Number.isFinite(id) || !parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  try {
    const added = await addDeckCard(await getDb(), id, parsed.data.oracleId, parsed.data);
    return NextResponse.json({ ok: true, ...added }, { status: 201 });
  } catch (err) {
    // 404 only when the deck or card isn't there; a fault on the server is a 500, which a device's outbox tries again.
    return errorResponse(err);
  }
}
