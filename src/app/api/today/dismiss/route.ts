import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { dismissNews, NEWS_KEYS } from "@/lib/today/news";

export const runtime = "nodejs";

const body = z.object({ key: z.enum(NEWS_KEYS as [string, ...string[]]) });

/** POST /api/today/dismiss { key }: take one of Today's news rows away (src/lib/today/news.ts). */
export async function POST(req: Request) {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  await dismissNews(await getDb(), parsed.data.key as (typeof NEWS_KEYS)[number]);
  return NextResponse.json({ ok: true });
}
