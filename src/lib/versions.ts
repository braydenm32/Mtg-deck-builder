import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/db/client";
import { formatDate } from "@/lib/format";
import { readMeta } from "@/lib/meta";

/**
 * Values in `meta` that the database itself changes, through triggers (drizzle/0025_versions.sql),
 * whenever what they cover changes, whichever code wrote it: a new random value each time, so
 * compare them for equality only.
 *
 * - version:collection: your copies (any change to a stack), and the card names and prices their
 *   totals are worked out from (src/lib/collection/summary.ts keeps the totals under it).
 * - version:data: your decks and their cards, wants, price alerts, imports and games.
 */
export const COLLECTION_VERSION = "version:collection";
export const DATA_VERSION = "version:data";

/**
 * While this row is in `meta`, the card and printing triggers don't move version:collection for
 * every row they fire on: they mark the row once (a "!" on the end) and `bulkWrite` moves the
 * version once (drizzle/0029_version_hold.sql).
 */
const VERSION_HOLD = "version:hold";

type Runner = { run: Db["run"] };

/**
 * Statements that write many cards or printings, wrapped so the database moves version:collection
 * once for all of them instead of once a row (the free plan counts every row written, and a card
 * download changes tens of thousands of prices). Run what comes back as ONE batch or inside ONE
 * transaction, in order: the hold it sets must not outlive the writes.
 */
export function bulkWrite(db: Runner, items: BatchItem<"sqlite">[]): BatchItem<"sqlite">[] {
  return [
    db.run(sql`INSERT INTO meta (key, value) VALUES (${VERSION_HOLD}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`),
    ...items,
    db.run(sql`INSERT INTO meta (key, value) SELECT ${COLLECTION_VERSION}, lower(hex(randomblob(8)))
      WHERE EXISTS (SELECT 1 FROM meta WHERE key = ${VERSION_HOLD} AND value LIKE '%!')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`),
    db.run(sql`DELETE FROM meta WHERE key = ${VERSION_HOLD}`),
  ];
}

/** What a key holds before anything has changed it (a database from before the triggers). */
export const NO_VERSION = "-";

export async function versionOf(db: Db, key: string): Promise<string> {
  return (await readMeta(db, key)) ?? NO_VERSION;
}

/**
 * A version of everything the pages the service worker keeps (Today, Decks, Collection, each deck's
 * tabs) are drawn from: your data, the settings, the date (Today says "today"), and the app itself
 * (a new deployment draws pages differently). The worker saves its pages again only when this has
 * changed (public/sw.js, warm). One read of `meta`.
 */
export async function pagesVersion(db: Db, now = new Date()): Promise<string> {
  const [data, collection, settings] = await Promise.all([versionOf(db, DATA_VERSION), versionOf(db, COLLECTION_VERSION), readMeta(db, "settings")]);
  const app = process.env.VERCEL_DEPLOYMENT_ID ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "";
  return createHash("sha256")
    .update(JSON.stringify([data, collection, settings ?? "", formatDate(now), app]))
    .digest("base64url")
    .slice(0, 22);
}

/** Bump when the owned-cards answer (ownedSummary) changes shape, so devices fetch it again. */
const OWNED_FORMAT = 1;

/**
 * The ETag of GET /api/collection/owned: your copies and your decks' versions, which the database
 * moves on any write to stacks, decks or deck cards (all ownedSummary reads). One read of `meta`, so
 * an unchanged answer is a 304 without working it out.
 */
export async function ownedTag(db: Db): Promise<string> {
  const [data, collection] = await Promise.all([versionOf(db, DATA_VERSION), versionOf(db, COLLECTION_VERSION)]);
  const h = createHash("sha256").update(JSON.stringify([OWNED_FORMAT, data, collection])).digest("base64url").slice(0, 16);
  return `"o-${h}"`;
}
