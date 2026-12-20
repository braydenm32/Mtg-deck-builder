import { eq, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { NextResponse } from "next/server";
import type { Db } from "@/db/client";
import { requestKeys } from "@/db/schema";

/**
 * Writes that must not happen twice. The device's collection outbox (src/lib/offline/collection-outbox.ts)
 * sends each write with its own key in an Idempotency-Key header, and sends it again, with the same
 * key, when it never heard back (the signal dropped after the server had done it). A route that adds
 * copies or records a sale runs through `once`: a key it has seen gets the answer it got the first
 * time, and the work isn't done again.
 *
 * Cost on the hosted database: one read by primary key per keyed write; the key is written in the
 * same batch (or transaction) as the work, so the two can't come apart, and the answer is filled in
 * after. Keys older than KEEP_MS are cleared by about one write in CLEAR_ONE_IN, not by every one.
 */

export const IDEMPOTENCY_HEADER = "Idempotency-Key";
/** How long a key is remembered: longer than a phone is likely to sit offline with a write waiting. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const CLEAR_ONE_IN = 50;

/** Something statements can be built on: the database, or an open transaction. */
type On = Pick<Db, "insert" | "delete">;
/** Statements to run with the work, in its batch or transaction: they claim the key. */
export type Claim = (on: On) => BatchItem<"sqlite">[];
const NO_CLAIM: Claim = () => [];

/** The request's key, if it sent a usable one. */
export function requestKey(req: Request): string | undefined {
  const k = req.headers.get(IDEMPOTENCY_HEADER)?.trim();
  return k && k.length <= 80 && /^[\w.:-]+$/.test(k) ? k : undefined;
}

/**
 * Run a route's work once per key. `work` gets the claim to put in its own write (see Claim) and
 * returns the response; answers below 500 are remembered for the key, a server fault is not (the
 * device tries again, and the work's write, claim included, didn't happen). Without a key the work
 * just runs.
 */
export async function once(req: Request, db: Db, work: (claim: Claim) => Promise<NextResponse>): Promise<NextResponse> {
  const key = requestKey(req);
  if (!key) return work(NO_CLAIM);
  const [seen] = await db.select({ status: requestKeys.status, answer: requestKeys.answer }).from(requestKeys).where(eq(requestKeys.key, key));
  // Done before. A null status: the work went through but its answer wasn't saved.
  if (seen) return NextResponse.json(seen.answer ?? { repeat: true }, { status: seen.status ?? 200 });
  const at = new Date().toISOString();
  const claim: Claim = (on) => {
    const out: BatchItem<"sqlite">[] = [on.insert(requestKeys).values({ key, at })];
    if (Math.random() * CLEAR_ONE_IN < 1) out.push(on.delete(requestKeys).where(lt(requestKeys.at, new Date(Date.now() - KEEP_MS).toISOString())));
    return out;
  };
  const res = await work(claim);
  if (res.status < 500) {
    const answer = await res
      .clone()
      .json()
      .catch(() => null);
    // An answer that came before any write (a refusal, "not found") has no claim yet: this adds it.
    await db
      .insert(requestKeys)
      .values({ key, at, status: res.status, answer })
      .onConflictDoUpdate({ target: requestKeys.key, set: { status: res.status, answer } });
  }
  return res;
}
