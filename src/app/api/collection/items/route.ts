import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { redeal } from "@/lib/collection/deck-claims";
import { addCards } from "@/lib/collection/service";
import { addEntries } from "@/lib/collection/readd";
import { addRequestSchema } from "@/lib/collection/schemas";
import { errorResponse } from "@/lib/errors";
import { once } from "@/lib/idempotency";

export const runtime = "nodejs";

/**
 * POST /api/collection/items
 * { "source": "scanner", "cards": [ { "scryfallId": "...", "quantity": 1, "finish": "foil" },
 *                                   { "identity": { "name": "Sol Ring", "setCode": "c21" }, "quantity": 2 } ],
 *   "reclaim"?: [deckId, ...] }  (undoing a removal: these decks take a copy again)
 *   "restore"?: true }  (putting copies back: the want list stays as it is)
 * -> { added: [{ index, itemId, printingId, quantity }], unmatched: [{ index, reason }],
 *      wanted?: [{ oracleId, quantity, addedAt }] }  (copies that came off the want list)
 * Sent again with the same Idempotency-Key header, it answers as before and adds nothing.
 */
export async function POST(req: Request) {
  const parsed = addRequestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request", issues: parsed.error.issues }, { status: 400 });
  }
  const entries = addEntries(parsed.data.cards);
  try {
    const db = await getDb();
    return await once(req, db, async (claim) => {
      const result = await addCards(db, entries, { source: parsed.data.source, restore: parsed.data.restore }, {}, claim);
      // Undoing a removal: the decks that lost a copy take one again.
      if (parsed.data.reclaim?.length && result.added.length) await redeal(db, parsed.data.reclaim);
      return NextResponse.json(result, { status: result.added.length ? 201 : 422 });
    });
  } catch (e) {
    return errorResponse(e);
  }
}
