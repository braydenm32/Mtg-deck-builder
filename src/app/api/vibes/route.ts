import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { createVibe } from "@/lib/vibes/edit";
import { listVibes } from "@/lib/vibes/store";

export const runtime = "nodejs";
// Making a vibe runs CLIP's text encoder (about a second, more on a cold start).
export const maxDuration = 60;

const createSchema = z.object({ phrase: z.string().trim().min(1).max(120), name: z.string().trim().min(1).max(60).optional() });

/** GET /api/vibes: your saved vibes, newest first. */
export async function GET() {
  const list = await listVibes(await getDb());
  return NextResponse.json({ vibes: list.map((v) => ({ id: v.id, name: v.name, phrase: v.phrase, likes: v.likes.length, dislikes: v.dislikes.length })) });
}

/** POST /api/vibes { phrase, name? }: save a vibe ("gothic", "cozy tavern") to score card art against. */
export async function POST(req: Request) {
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Describe the vibe in a few words." }, { status: 400 });
  const v = await createVibe(await getDb(), parsed.data.phrase, parsed.data.name);
  return NextResponse.json({ id: v.id, name: v.name, phrase: v.phrase });
}
