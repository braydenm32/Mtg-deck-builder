import { getDb } from "@/db/client";
import { makeBackup, noteBackup } from "@/lib/backup";
import { exportFileName } from "@/lib/collection/export";
import { downloadResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/backup -> a gzipped JSON file (.json.gz) of everything that's yours (src/lib/backup.ts). */
export async function GET() {
  const db = await getDb();
  const now = new Date();
  const backup = await makeBackup(db, now);
  await noteBackup(db, "download", now);
  return downloadResponse(JSON.stringify(backup), "application/json", exportFileName("backup", "json.gz"), { gzip: true });
}
