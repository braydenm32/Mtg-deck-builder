import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { renameFriend } from "@/lib/deck/friends";
import { NAME_MAX } from "@/lib/deck/pod";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

const body = z.object({ from: z.string().trim().min(1).max(NAME_MAX), to: z.string().trim().min(1).max(NAME_MAX) });

/**
 * POST /api/friends/rename { from, to }: change a friend's name in every game they're in. A name
 * that's already someone else's puts the two together. 404 when no game names `from`.
 */
export async function POST(req: Request) {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  try {
    return NextResponse.json({ games: await renameFriend(await getDb(), parsed.data.from, parsed.data.to) });
  } catch (e) {
    return errorResponse(e);
  }
}
