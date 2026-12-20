import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { currentCounts, MAX_BACKUP_BYTES, parseBackup, restoreBackup } from "@/lib/backup";
import { uploadedText } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TOO_BIG = `That file is too big to be a backup from this app (over ${MAX_BACKUP_BYTES / 1_000_000} MB unpacked). Nothing was changed.`;

/**
 * POST /api/backup/restore[?confirm=1], body: the backup file (plain or gzipped).
 * Without confirm it only checks the file: { ok, backup: counts, current: counts, complete }.
 * With confirm=1 it replaces everything that's yours (src/lib/backup.ts) with the file's: { ok, counts }.
 */
export async function POST(req: Request) {
  const text = await uploadedText(req, { maxBytes: MAX_BACKUP_BYTES }).catch((e) => (e instanceof RangeError ? null : ""));
  if (text === null) return NextResponse.json({ ok: false, error: TOO_BIG }, { status: 413 });
  const parsed = parseBackup(text);
  if (!parsed.ok) return NextResponse.json(parsed, { status: 400 });
  const db = await getDb();
  if (new URL(req.url).searchParams.get("confirm") !== "1") {
    const current = await currentCounts(db);
    // Backups from before 20 Dec 2026 have no deck history or vibes; restoring one keeps those here.
    const complete = !!parsed.backup.deckSnapshots;
    return NextResponse.json({ ok: true, backup: parsed.counts, exportedAt: parsed.backup.exportedAt, current, complete });
  }
  const res = await restoreBackup(db, parsed.backup);
  return NextResponse.json(res, { status: res.ok ? 200 : 422 });
}
