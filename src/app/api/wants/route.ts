import { NextResponse } from "next/server";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db/client";
import { cards } from "@/db/schema";
import { addWant, addWants, removeWant, removeWants, wantList } from "@/lib/collection/wants";

export const runtime = "nodejs";

const body = z.object({ oracleId: z.string().min(1).max(64), quantity: z.number().int().min(1).max(99).default(1) });
/** Several cards at once (a set's missing cards), one copy each; DELETE with the same takes them off. */
const many = z.object({ oracleIds: z.array(z.string().min(1).max(64)).min(1).max(1000) });

/** GET /api/wants -> the want list (see src/lib/collection/wants.ts). */
export async function GET() {
  return NextResponse.json({ wants: await wantList(await getDb()) });
}

/**
 * POST /api/wants { oracleId, quantity? } adds copies you want; DELETE /api/wants { oracleId } takes your adds off.
 * POST { oracleIds } wants one of each that isn't on the list yet (-> { added }); DELETE { oracleIds } takes them off.
 */
export async function POST(req: Request) {
  const json = await req.json().catch(() => null);
  const several = many.safeParse(json);
  if (several.success) {
    const db = await getDb();
    const known = await db.select({ oracleId: cards.oracleId }).from(cards).where(inArray(cards.oracleId, several.data.oracleIds));
    return NextResponse.json({ added: await addWants(db, known.map((k) => k.oracleId)) });
  }
  const parsed = body.safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const db = await getDb();
  const [card] = await db.select({ name: cards.name }).from(cards).where(eq(cards.oracleId, parsed.data.oracleId));
  if (!card) return NextResponse.json({ error: "Card not found" }, { status: 404 });
  const quantity = await addWant(db, parsed.data.oracleId, parsed.data.quantity);
  return NextResponse.json({ name: card.name, quantity });
}

export async function DELETE(req: Request) {
  const json = await req.json().catch(() => null);
  const several = many.safeParse(json);
  if (several.success) {
    await removeWants(await getDb(), several.data.oracleIds);
    return NextResponse.json({ removed: several.data.oracleIds.length });
  }
  const parsed = body.pick({ oracleId: true }).safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const row = await removeWant(await getDb(), parsed.data.oracleId);
  return NextResponse.json({ removed: row ?? null });
}
