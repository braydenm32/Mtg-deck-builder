import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { redeal } from "@/lib/collection/deck-claims";
import { addCards } from "@/lib/collection/service";
import { addEntries } from "@/lib/collection/readd";
import { addRequestSchema } from "@/lib/collection/schemas";

export const runtime = "nodejs";

/**
 * POST /api/collection/items
 * { "source": "scanner", "cards": [ { "scryfallId": "...", "quantity": 1, "finish": "foil" },
 *                                   { "identity": { "name": "Sol Ring", "setCode": "c21" }, "quantity": 2 } ],
 *   "reclaim"?: [deckId, ...] }  (undoing a removal: these decks take a copy again)
 * -> { added: [{ index, itemId, printingId, quantity }], unmatched: [{ index, reason }] }
 */
export async function POST(req: Request) {
  const parsed = addRequestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request", issues: parsed.error.issues }, { status: 400 });
  }
  const entries = addEntries(parsed.data.cards);
  const db = await getDb();
  const result = await addCards(db, entries, { source: parsed.data.source });
  // Undoing a removal: the decks that lost a copy take one again.
  if (parsed.data.reclaim?.length && result.added.length) await redeal(db, parsed.data.reclaim);
  return NextResponse.json(result, { status: result.added.length ? 201 : 422 });
}
