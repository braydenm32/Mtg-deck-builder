import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { collectionSets } from "@/lib/collection/query";

export const runtime = "nodejs";

/** GET /api/collection/sets -> { sets: [{ code, name }] }: the sets you own cards from, for the Collection filters. */
export async function GET() {
  const rows = await collectionSets(await getDb());
  return NextResponse.json({ sets: rows.map((r) => ({ code: r.code, name: r.name })) });
}
