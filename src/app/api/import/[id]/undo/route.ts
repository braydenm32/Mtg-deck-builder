import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { previewUndo, undoImport } from "@/lib/collection/import";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

const CANT = { error: "Only the latest import from each app can be undone, once." };

const idOf = async (params: Promise<{ id: string }>) => Number.parseInt((await params).id, 10);

/**
 * GET /api/import/:id/undo -> what Undo would do now, for the sheet that asks first:
 * { kind: "changes", undo, kept, names } (the import's own changes, and the cards changed since that
 * it leaves as they are) or { kind: "snapshot", since } (an older import: cards changed since that it
 * would put back too).
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = await idOf(params);
  if (!Number.isFinite(id)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  try {
    const preview = await previewUndo(await getDb(), id);
    return preview ? NextResponse.json(preview) : NextResponse.json(CANT, { status: 409 });
  } catch (e) {
    return errorResponse(e);
  }
}

/** POST /api/import/:id/undo -> reverses what the import did: { undone, kept, names }. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = await idOf(params);
  if (!Number.isFinite(id)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  try {
    const done = await undoImport(await getDb(), id);
    return done ? NextResponse.json(done) : NextResponse.json(CANT, { status: 409 });
  } catch (e) {
    return errorResponse(e);
  }
}
