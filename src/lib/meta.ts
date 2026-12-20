import { inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { meta } from "@/db/schema";

/**
 * One `meta` value by key, undefined when not set. Reads asked for together (in the same turn of
 * the event loop, e.g. by the helpers a page starts with Promise.all) go to the database as one
 * `WHERE key IN (…)` query: on the hosted database each query is a round trip, and Today alone
 * used to read eleven keys one by one.
 *
 * Only for reads. Code that writes a key and reads it back should await the write first (as it
 * would anyway): a read waits for the end of the current turn before it is sent.
 */
export function readMeta(db: Db, key: string): Promise<string | undefined> {
  let batch = pending.get(db);
  if (!batch) {
    const fresh: Batch = new Map();
    batch = fresh;
    pending.set(db, fresh);
    setImmediate(() => {
      pending.delete(db);
      void flush(db, fresh);
    });
  }
  const waiters = batch.get(key) ?? [];
  batch.set(key, waiters);
  return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
}

/** Several `meta` values at once: key → value, for the keys that are set. */
export async function readMetas(db: Db, keys: readonly string[]): Promise<Map<string, string>> {
  const values = await Promise.all(keys.map((k) => readMeta(db, k)));
  const out = new Map<string, string>();
  keys.forEach((k, i) => values[i] !== undefined && out.set(k, values[i]!));
  return out;
}

type Waiter = { resolve: (v: string | undefined) => void; reject: (e: unknown) => void };
type Batch = Map<string, Waiter[]>;
const pending = new WeakMap<Db, Batch>();

async function flush(db: Db, batch: Batch) {
  try {
    const rows = await db.select().from(meta).where(inArray(meta.key, [...batch.keys()]));
    const byKey = new Map(rows.map((r) => [r.key, r.value]));
    for (const [key, waiters] of batch) for (const w of waiters) w.resolve(byKey.get(key));
  } catch (e) {
    for (const waiters of batch.values()) for (const w of waiters) w.reject(e);
  }
}
