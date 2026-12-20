import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db/client";

/* A cold start on the hosted database: an up-to-date database skips the migrator's three round trips. */

let dir = "";
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DB_TRACE;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe("opening the database", () => {
  it("migrates a new database, then opens it again with one read", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mtg-open-"));
    const url = `file:${path.join(dir, "t.db")}`;
    const first = await openDb(url);
    const tables = await first.$client.execute("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'collection_items'");
    expect(Number(tables.rows[0].n)).toBe(1);
    first.$client.close();

    process.env.DB_TRACE = "1";
    const trips: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void (typeof a[0] === "string" && a[0].startsWith("[db-trip]") && trips.push(a[0])));
    const again = await openDb(url);
    again.$client.close();
    const notPragmas = trips.filter((t) => !t.includes("PRAGMA"));
    expect(notPragmas).toHaveLength(1);
    expect(notPragmas[0]).toMatch(/__drizzle_migrations/);
  });
});
