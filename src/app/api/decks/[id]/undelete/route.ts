import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { undoDeleteDeck } from "@/lib/deck/store";

export const runtime = "nodejs";

/** POST /api/decks/:id/undelete: bring back the deck just deleted (the toast's Undo). 410 when it can't be. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number.parseInt((await params).id, 10);
  if (!Number.isFinite(id)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  const ok = await undoDeleteDeck(await getDb(), id);
  return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "That deck can’t be brought back any more." }, { status: 410 });
}
