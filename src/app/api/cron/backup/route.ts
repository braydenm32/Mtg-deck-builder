import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { safeEqual } from "@/lib/auth";
import { makeBackup, noteBackup } from "@/lib/backup";
import { exportFileName } from "@/lib/collection/export";
import { downloadResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/cron/backup: the same gzipped backup as Settings › Download a backup, for the nightly
 * off-site copy (.github/workflows/backup.yml, docs/hosting.md). It hands out your whole collection,
 * so unlike the other cron routes it only answers `Authorization: Bearer <CRON_SECRET>`: with no
 * CRON_SECRET set it answers 401 to everyone. The lock lets /api/cron/ through (middleware.ts).
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Not allowed" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const db = await getDb();
  const now = new Date();
  const body = JSON.stringify(await makeBackup(db, now));
  await noteBackup(db, "nightly", now);
  return downloadResponse(body, "application/json", exportFileName("backup", "json.gz"), { gzip: true });
}
