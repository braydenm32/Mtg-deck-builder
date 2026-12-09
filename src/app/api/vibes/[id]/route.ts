import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { updateVibe } from "@/lib/vibes/edit";
import { deleteVibe, getVibe } from "@/lib/vibes/store";

export const runtime = "nodejs";
export const maxDuration = 60;

const art = z.string().regex(/^[0-9a-f-]{36}$/);
const patchSchema = z.object({
  phrase: z.string().trim().min(1).max(120).optional(),
  like: art.optional(),
  dislike: art.optional(),
  clear: art.optional(),
});

type Ctx = { params: Promise<{ id: string }> };

/** PATCH /api/vibes/:id { phrase? } or one of { like | dislike | clear: artwork ID }: reword or tune a vibe. */
export async function PATCH(req: Request, { params }: Ctx) {
  const id = Number.parseInt((await params).id, 10);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!Number.isFinite(id) || !parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const v = await updateVibe(await getDb(), id, parsed.data);
  if (!v) return NextResponse.json({ error: "Vibe not found" }, { status: 404 });
  return NextResponse.json({ id: v.id, name: v.name, phrase: v.phrase, likes: v.likes.length, dislikes: v.dislikes.length });
}

/** DELETE /api/vibes/:id: the vibe goes, and comes off any deck's look. */
export async function DELETE(_req: Request, { params }: Ctx) {
  const id = Number.parseInt((await params).id, 10);
  if (!Number.isFinite(id)) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const db = await getDb();
  if (!(await getVibe(db, id))) return NextResponse.json({ error: "Vibe not found" }, { status: 404 });
  await deleteVibe(db, id);
  return new NextResponse(null, { status: 204 });
}
