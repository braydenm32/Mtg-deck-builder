import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { getItem, rewantStatements, setQuantity } from "@/lib/collection/service";

export const runtime = "nodejs";

const body = z.object({
  itemId: z.number().int().positive(),
  quantity: z.number().int().positive().max(1000).default(1),
  /** Copies the scan took off the want list (its answer's `wanted`): they go back on. */
  wanted: z.number().int().min(0).max(99).optional(),
});

/**
 * POST /api/scan/undo { itemId, quantity?, wanted? }
 * Takes back copies a scan added: lowers the stack by `quantity` (default 1) and removes it at 0.
 * Works from the stack's current size, so it's safe even if other copies were added since.
 * -> { itemId, quantity }  (quantity 0 = stack removed)
 */
export async function POST(req: Request) {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const db = await getDb();
  const item = await getItem(db, parsed.data.itemId);
  if (!item) return NextResponse.json({ itemId: parsed.data.itemId, quantity: 0 });
  const quantity = Math.max(0, item.quantity - parsed.data.quantity);
  await setQuantity(db, item.id, quantity);
  const back = rewantStatements(db, [{ oracleId: item.oracleId, quantity: parsed.data.wanted ?? 0, addedAt: new Date().toISOString() }]);
  if (back[0]) await db.batch([back[0]]);
  return NextResponse.json({ itemId: item.id, quantity });
}
