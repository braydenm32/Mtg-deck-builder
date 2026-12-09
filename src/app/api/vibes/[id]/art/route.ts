import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { getVibe, vibeArt } from "@/lib/vibes/store";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/vibes/:id/art?mine=1&offset=0&limit=24: the artworks most in the vibe, best first. */
export async function GET(req: Request, { params }: Ctx) {
  const id = Number.parseInt((await params).id, 10);
  const q = new URL(req.url).searchParams;
  const db = await getDb();
  const v = Number.isFinite(id) ? await getVibe(db, id) : undefined;
  if (!v) return NextResponse.json({ error: "Vibe not found" }, { status: 404 });
  const offset = Math.max(0, Number.parseInt(q.get("offset") ?? "0", 10) || 0);
  const limit = Math.min(60, Math.max(1, Number.parseInt(q.get("limit") ?? "24", 10) || 24));
  return NextResponse.json(await vibeArt(db, v, { mine: q.get("mine") === "1", offset, limit }));
}
