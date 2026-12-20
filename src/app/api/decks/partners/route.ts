import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { partnerOptions } from "@/lib/deck/partners";

export const runtime = "nodejs";

/**
 * GET /api/decks/partners?commander=<oracleId>[&q=<name>] -> { kind, named?, cards }: what second
 * commander the first allows (partner, background, doctor, companion or none) and the cards that can
 * be it: yours (and the one a "Partner with" names) with no `q`, any matching card with one.
 */
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const commander = sp.get("commander");
  if (!commander) return NextResponse.json({ error: "Which commander?" }, { status: 400 });
  const found = await partnerOptions(await getDb(), commander, sp.get("q")?.slice(0, 80) ?? undefined);
  return found ? NextResponse.json(found) : NextResponse.json({ error: "Commander not found" }, { status: 404 });
}
