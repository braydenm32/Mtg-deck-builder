import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";
import { lookUpScannedCard, moveScannedCopy, pullScannedCopy } from "@/lib/collection/scan-owned";
import { errorResponse } from "@/lib/errors";
import { once } from "@/lib/idempotency";

export const runtime = "nodejs";

const oracleId = z.string().min(1).max(64);
const printingId = z.string().min(1).max(64);
const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), oracleId, printingId, finish: z.enum(["nonfoil", "foil", "etched"]), lang: z.string().max(8).optional(), location: z.string().max(PLACE_MAX_LENGTH) }),
  z.object({ action: z.literal("pull"), oracleId, deckId: z.number().int().positive() }),
]);

/**
 * GET /api/scan/owned?oracleId=…&printingId=…
 * A scanned card you may already own: copies, copies of this printing, free copies, where they are and
 * which decks hold one. -> LookupAnswer (owned 0 when you have none). Read-only.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const parsed = z.object({ oracleId, printingId: printingId.optional() }).safeParse({ oracleId: url.searchParams.get("oracleId") ?? undefined, printingId: url.searchParams.get("printingId") ?? undefined });
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  try {
    const db = await getDb();
    return NextResponse.json(await lookUpScannedCard(db, parsed.data.oracleId, parsed.data.printingId));
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * POST /api/scan/owned
 * - { action: "move", oracleId, printingId, finish, lang?, location }: one of your copies (the best
 *   match for what was scanned) moves to `location`. -> MoveAnswer; 404 when you have no copy. Undo:
 *   PATCH /api/collection/items/:to.itemId { location: from.location, moveQuantity: 1 }.
 * - { action: "pull", oracleId, deckId }: the card joins the deck, holding one of your copies.
 *   -> PullAnswer; Undo: DELETE /api/scan/into { kind: "deck", deckId, cardId }.
 * Sent again with the same Idempotency-Key header (the device's outbox), it answers as before.
 */
export async function POST(req: Request) {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const data = parsed.data;
  try {
    const db = await getDb();
    return await once(req, db, async (claim) => {
      if (data.action === "move") return NextResponse.json(await moveScannedCopy(db, data, data.location, claim));
      // The pull's key is kept just after the work (as /api/scan/into does), not in the same write.
      const r = await pullScannedCopy(db, data.deckId, data.oracleId);
      return r ? NextResponse.json(r) : NextResponse.json({ error: "That deck is gone" }, { status: 404 });
    });
  } catch (e) {
    return errorResponse(e);
  }
}
