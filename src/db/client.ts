import type { Client } from "@libsql/client";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
// The web entry only wraps the client it's given; the default one also loads the native engine.
import { drizzle } from "drizzle-orm/libsql/web";
import { migrate } from "drizzle-orm/libsql/migrator";
import fs from "node:fs";
import path from "node:path";
import { envDatabaseToken, envDatabaseUrl, isPreview, PREVIEW_WITHOUT_DATABASE } from "./env";
import * as schema from "./schema";

export type Db = LibSQLDatabase<typeof schema> & { $client: Client };

const MIGRATIONS = path.join(process.cwd(), "drizzle");

/**
 * Database location: DATABASE_URL (e.g. "file:./data/mtg.db" or a libsql:// URL), or the
 * TURSO_DATABASE_URL that Vercel's Turso integration sets; default ./data/mtg.db. A Vercel preview
 * uses PREVIEW_DATABASE_URL only, never the live database (src/db/env.ts).
 */
export function databaseUrl(): string {
  const url = envDatabaseUrl();
  if (url) return url;
  if (isPreview()) throw new Error(PREVIEW_WITHOUT_DATABASE);
  if (process.env.VERCEL) {
    // Vercel has no disk to keep a database file on; without a hosted database nothing can be saved.
    throw new Error(
      "No database connected. In Vercel, open this project's Storage tab, add a Turso database and connect it, then redeploy (see docs/hosting.md).",
    );
  }
  return `file:${path.join(process.cwd(), "data", "mtg.db")}`;
}

/** True when the database is a hosted libSQL server (Turso) rather than a file on this machine. */
export function isRemoteDb(url = databaseUrl()): boolean {
  return !url.startsWith("file:");
}

/** True when this connection goes over the network (each query is a round trip, no long transactions). */
export function isRemote(db: Db): boolean {
  return db.$client.protocol !== "file";
}

const authToken = envDatabaseToken;

/**
 * Dev only: DB_LATENCY_MS=8 adds that delay to every round trip, so a local copy behaves like the
 * hosted database (every query is a network trip to Turso), and DB_TRACE=1 logs each trip as
 * "[db-trip]". `npm run bench:pages` uses both to time pages. Never set on Vercel.
 */
function simulateRemote(client: Client): Client {
  const latency = Number(process.env.DB_LATENCY_MS ?? 0);
  const trace = process.env.DB_TRACE === "1";
  if (!latency && !trace) return client;
  const trip = async (what: string) => {
    if (trace) console.log(`[db-trip] ${what.replace(/\s+/g, " ").trim()}`);
    if (latency) await new Promise((r) => setTimeout(r, latency));
  };
  const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as { sql?: string })?.sql ?? ""));
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, recv) {
        const v = Reflect.get(t, prop, recv);
        if (typeof v !== "function") return v;
        if (prop === "execute") return async (s: unknown, a?: unknown) => (await trip(sqlOf(s)), v.call(t, s, a));
        if (prop === "batch") return async (s: unknown[], m?: unknown) => (await trip(s.map(sqlOf).join(" ;; ")), v.call(t, s, m));
        if (prop === "executeMultiple" || prop === "migrate") return async (s: unknown) => (await trip(String(prop)), v.call(t, s));
        if (prop === "transaction") return async (m?: unknown) => (await trip("begin"), wrap(await v.call(t, m)));
        if (prop === "commit" || prop === "rollback") return async () => (await trip(String(prop)), v.call(t));
        return v.bind(t);
      },
    });
  return wrap(client);
}

/** Open a database and bring its schema up to date. */
export async function openDb(url = databaseUrl()): Promise<Db> {
  if (url.startsWith("file:") && !url.includes(":memory:")) {
    fs.mkdirSync(path.dirname(url.slice("file:".length)), { recursive: true });
  }
  // A hosted database is reached over HTTPS, which the web build of the client does without the
  // native SQLite engine; on Vercel that engine is left out of the functions (next.config.ts).
  const { createClient } = url.startsWith("file:") ? await import("@libsql/client") : await import("@libsql/client/web");
  const client = simulateRemote(createClient({ url, authToken: authToken() }));
  if (url.startsWith("file:")) {
    // WAL lets the browser keep reading while a bulk sync writes.
    await client.execute("PRAGMA journal_mode = WAL");
    await client.execute("PRAGMA busy_timeout = 5000");
  }
  const db = drizzle(client, { schema }) as Db;
  if (!(await upToDate(client))) await migrate(db, { migrationsFolder: MIGRATIONS });
  return db;
}

/** The newest migration's time, from drizzle's journal (what the migrator compares). */
function newestMigration(): number {
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta", "_journal.json"), "utf8")) as { entries: { when: number }[] };
  return Math.max(...journal.entries.map((e) => e.when));
}

/**
 * Has the database had every migration? One read, where the migrator takes three round trips (its
 * table, its last row, an empty batch) on every cold start. Any doubt (no table yet, an older
 * database) and the migrator runs as before.
 */
async function upToDate(client: Client): Promise<boolean> {
  try {
    const { rows } = await client.execute(`SELECT created_at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1`);
    return rows.length > 0 && Number(rows[0].created_at) >= newestMigration();
  } catch {
    return false;
  }
}

// One shared connection per server process (survives Next.js dev hot reloads).
const globalForDb = globalThis as unknown as { __mtgDb?: Promise<Db> };

/**
 * One-off repairs of data older code left wrong, each recorded in `meta` so it runs once (after
 * that, one small read per server start). A failed repair doesn't stop the app; it's tried again on
 * the next start.
 */
async function repair(db: Db): Promise<Db> {
  try {
    const { repairDeckLinks } = await import("@/lib/collection/deck-claims");
    await repairDeckLinks(db);
  } catch (e) {
    console.error("Couldn't repair deck links:", e);
  }
  return db;
}

export function getDb(): Promise<Db> {
  if (!globalForDb.__mtgDb) {
    const p = openDb().then(repair);
    // A failed open (database unreachable for a moment) shouldn't stick for the life of the server.
    p.catch(() => {
      if (globalForDb.__mtgDb === p) delete globalForDb.__mtgDb;
    });
    globalForDb.__mtgDb = p;
  }
  return globalForDb.__mtgDb;
}
