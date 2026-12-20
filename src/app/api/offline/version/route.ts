import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { pagesVersion } from "@/lib/versions";

export const runtime = "nodejs";

/**
 * GET /api/offline/version -> { version }: changes when anything the pages kept on the device show
 * has changed. The service worker asks before saving pages again in the background, and skips the
 * ones it saved under the same version (public/sw.js). One small read.
 */
export async function GET() {
  return NextResponse.json({ version: await pagesVersion(await getDb()) }, { headers: { "cache-control": "private, no-store" } });
}
