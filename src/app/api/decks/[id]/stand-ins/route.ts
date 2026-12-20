import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { deckStandIns } from "@/lib/deck/stand-ins";

export const runtime = "nodejs";

/** GET /api/decks/:id/stand-ins -> { standIns }: cards of yours to play for now in place of ones you don't own (src/lib/deck/stand-ins.ts). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number.parseInt((await params).id, 10);
  const standIns = Number.isFinite(id) ? await deckStandIns(await getDb(), id) : undefined;
  return standIns ? NextResponse.json({ standIns }) : NextResponse.json({ error: "Not found" }, { status: 404 });
}
