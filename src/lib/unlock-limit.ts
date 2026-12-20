import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";

/**
 * The unlock page's guess limit (src/app/unlock/route.ts). Wrong passwords are counted per address
 * the request came from, so a bot guessing from one place can't lock your other devices out, with a
 * looser count over every address as a backstop. The counts live in `meta`, so a restart or a second
 * server doesn't reset them, and they're only read and written when a try is WRONG: a right password
 * and every ordinary page cost nothing. Each server also remembers the locks it has seen, so a locked
 * address is turned away before its password is even checked.
 *
 * Keys: "unlock:ip:<hash of the address>" and "unlock:all" hold "<count>:<window start ms>";
 * "unlock:day:<YYYY-MM-DD>" counts the day's wrong tries for Settings ("4 wrong password tries this
 * week"). Addresses are stored hashed, not as they are.
 */

export const WINDOW_MS = 15 * 60 * 1000;
/** Wrong tries from one address in WINDOW_MS before it has to wait. */
export const MAX_PER_ADDRESS = 10;
/** Wrong tries from every address together (not counting ones already locked) before everyone waits. */
export const MAX_OVERALL = 100;
const KEEP_DAYS = 7;

const g = globalThis as unknown as { __unlockLocks?: Map<string, number> };
const locks = () => (g.__unlockLocks ??= new Map());
const ALL = "*";

/** Where the request came from: the first address Vercel's proxy forwarded (it sets the header itself). */
export function clientAddress(req: Request): string {
  const first = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip")?.trim() || "unknown";
}

const hashed = (address: string) => createHash("sha256").update(`mtg-deck-tutor:${address}`).digest("base64url").slice(0, 16);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** True when this server knows the address (or everyone) has to wait. No database read. */
export function lockedOut(address: string, now = Date.now()): boolean {
  const m = locks();
  for (const k of [hashed(address), ALL]) {
    const until = m.get(k);
    if (until !== undefined && until <= now) m.delete(k);
    else if (until !== undefined) return true;
  }
  return false;
}

/** Count one more in a windowed counter ("<count>:<start ms>"), atomically, returning its new value. */
const bump = (db: Db, key: string, now: number) =>
  db.all<{ value: string }>(sql`
    INSERT INTO meta (key, value) VALUES (${key}, ${`1:${now}`})
    ON CONFLICT(key) DO UPDATE SET value = CASE
      WHEN CAST(substr(meta.value, instr(meta.value, ':') + 1) AS INTEGER) <= ${now - WINDOW_MS} THEN excluded.value
      ELSE (CAST(substr(meta.value, 1, instr(meta.value, ':') - 1) AS INTEGER) + 1) || substr(meta.value, instr(meta.value, ':'))
    END
    RETURNING value`);

function counted(rows: { value: string }[], now: number): [count: number, start: number] {
  const [count, start] = (rows[0]?.value ?? `1:${now}`).split(":").map(Number);
  return [count || 1, start || now];
}

/**
 * Note a wrong try from `address`. Returns true when that address (or everyone) must now wait.
 * Two round trips: the address's count, then the daily and overall counts, with old keys pruned.
 */
export async function recordFailure(db: Db, address: string, now = Date.now()): Promise<boolean> {
  const key = hashed(address);
  const [n, start] = counted(await bump(db, `unlock:ip:${key}`, now), now);
  const over = n > MAX_PER_ADDRESS;
  if (over) locks().set(key, start + WINDOW_MS);
  const today = `unlock:day:${day(now)}`;
  const daily = db.run(sql`INSERT INTO meta (key, value) VALUES (${today}, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(meta.value AS INTEGER) + 1`);
  const prune = db.run(sql`DELETE FROM meta WHERE (key LIKE 'unlock:ip:%' AND CAST(substr(value, instr(value, ':') + 1) AS INTEGER) <= ${now - WINDOW_MS})
      OR (key LIKE 'unlock:day:%' AND key < ${`unlock:day:${day(now - KEEP_DAYS * 86_400_000)}`})`);
  // An address that's already locked doesn't count towards everyone's limit, so one bot can't trip it.
  if (over) {
    await db.batch([daily, prune]);
    return true;
  }
  const [, , all] = await db.batch([daily, prune, bump(db, "unlock:all", now)]);
  const [m, allStart] = counted(all, now);
  if (m > MAX_OVERALL) locks().set(ALL, allStart + WINDOW_MS);
  return m > MAX_OVERALL;
}

const memo = globalThis as unknown as { __unlockMemo?: Map<string, number[]> };

/**
 * When the database can't be reached, count on this server alone, so guessing is still slowed.
 * Returns true when the address must wait.
 */
export function recordFailureHere(address: string, now = Date.now()): boolean {
  const m = (memo.__unlockMemo ??= new Map<string, number[]>());
  const key = hashed(address);
  const tries = (m.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  tries.push(now);
  m.set(key, tries);
  if (tries.length > MAX_PER_ADDRESS) locks().set(key, tries[0] + WINDOW_MS);
  return tries.length > MAX_PER_ADDRESS;
}

/** Wrong tries in the last 7 days (today and the six before, UTC days), for Settings. One small read. */
export async function recentFailures(db: Db, now = Date.now()): Promise<number> {
  const rows = await db.all<{ value: string }>(
    sql`SELECT value FROM meta WHERE key >= ${`unlock:day:${day(now - 6 * 86_400_000)}`} AND key <= ${`unlock:day:${day(now)}`}`,
  );
  return rows.reduce((n, r) => n + (Number(r.value) || 0), 0);
}

/** Forget what this server remembers (tests). */
export function forgetLocks() {
  locks().clear();
  memo.__unlockMemo?.clear();
}
