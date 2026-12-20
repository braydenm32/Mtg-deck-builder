import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeNext } from "@/lib/auth";
import { clientAddress, forgetLocks, lockedOut, MAX_OVERALL, MAX_PER_ADDRESS, recentFailures, recordFailure, recordFailureHere, WINDOW_MS } from "@/lib/unlock-limit";
import { tempDb } from "./helpers";

// The unlock route counts wrong tries in the app's database: give it a throwaway one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mtg-unlock-"));
beforeAll(() => {
  process.env.DATABASE_URL = `file:${path.join(dir, "app.db")}`;
});
afterAll(() => {
  delete process.env.DATABASE_URL;
  fs.rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  forgetLocks();
});

/** Addresses that are another site, as a browser would read them. */
const OTHER_SITES = [
  "/\t/evil.example/x",
  "/\n/evil.example",
  "/\r/evil.example",
  "//evil.example",
  "/\\evil.example",
  "/\\/evil.example",
  "/.//evil.example",
  "/..//evil.example",
  "/\u0000/evil.example",
  "https://evil.example",
  "http:/evil.example",
  "javascript:alert(1)",
  " /decks",
];

describe("where unlocking goes next", () => {
  it("keeps paths on this site", () => {
    expect(safeNext("/decks/3?tab=cards")).toBe("/decks/3?tab=cards");
    expect(safeNext("/collection#data")).toBe("/collection#data");
    expect(safeNext("/collection?q=t:dragon%20c:r")).toBe("/collection?q=t:dragon%20c:r");
    expect(safeNext("/%09/evil.example")).toBe("/%09/evil.example");
    expect(safeNext(undefined)).toBe("/");
    expect(safeNext("")).toBe("/");
  });

  it("never sends you to another site", () => {
    for (const s of OTHER_SITES) {
      const next = safeNext(s);
      expect(new URL(next, "https://app.example").origin, JSON.stringify(s)).toBe("https://app.example");
    }
  });

  it("checks the unlock page's hidden field and the redirect after a right password", async () => {
    vi.stubEnv("APP_PASSWORD", "pw");
    vi.stubEnv("TOTP_SECRET", "");
    const { GET, POST } = await import("@/app/unlock/route");
    for (const s of OTHER_SITES) {
      const page = await (await GET(new Request(`http://localhost/unlock?next=${encodeURIComponent(s)}`))).text();
      const field = page.match(/name="next" value="([^"]*)"/)![1];
      expect(field, JSON.stringify(s)).toBe("/");
      const body = new FormData();
      body.set("password", "pw");
      body.set("next", s);
      const res = await POST(new Request("http://localhost/unlock", { method: "POST", body }));
      expect(res.status).toBe(303);
      expect(new URL(res.headers.get("location")!).origin, JSON.stringify(s)).toBe("http://localhost");
    }
  });
});

describe("the guess limit", () => {
  let t: Awaited<ReturnType<typeof tempDb>>;
  beforeEach(async () => {
    t = await tempDb();
  });
  afterEach(() => t.cleanup());

  it("reads the caller's address from the first forwarded hop", () => {
    const req = (h: Record<string, string>) => new Request("http://x/", { headers: h });
    expect(clientAddress(req({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }))).toBe("203.0.113.7");
    expect(clientAddress(req({ "x-real-ip": "198.51.100.2" }))).toBe("198.51.100.2");
    expect(clientAddress(req({}))).toBe("unknown");
  });

  it("locks one address after too many wrong tries, and not the others", async () => {
    const now = Date.now();
    for (let i = 0; i < MAX_PER_ADDRESS; i++) expect(await recordFailure(t.db, "203.0.113.7", now + i)).toBe(false);
    expect(lockedOut("203.0.113.7", now + 20)).toBe(false);
    expect(await recordFailure(t.db, "203.0.113.7", now + 20)).toBe(true);
    expect(lockedOut("203.0.113.7", now + 21)).toBe(true);
    expect(lockedOut("198.51.100.2", now + 21)).toBe(false);
    // The wait is over when the window is.
    expect(lockedOut("203.0.113.7", now + WINDOW_MS + 1)).toBe(false);
    expect(await recordFailure(t.db, "203.0.113.7", now + WINDOW_MS + 1)).toBe(false);
  });

  it("survives a restart: the count is in the database, not this server's memory", async () => {
    const now = Date.now();
    for (let i = 0; i < MAX_PER_ADDRESS; i++) await recordFailure(t.db, "203.0.113.7", now + i);
    forgetLocks(); // a cold start
    expect(lockedOut("203.0.113.7", now + 20)).toBe(false);
    expect(await recordFailure(t.db, "203.0.113.7", now + 20)).toBe(true);
  });

  it("has a looser limit over every address, which one locked address can't trip", async () => {
    const now = Date.now();
    for (let i = 0; i < MAX_PER_ADDRESS + 50; i++) await recordFailure(t.db, "203.0.113.7", now + i);
    forgetLocks();
    expect(lockedOut("198.51.100.2", now + 100)).toBe(false);
    let locked = false;
    for (let i = 0; i < MAX_OVERALL && !locked; i++) locked = await recordFailure(t.db, `10.1.${Math.floor(i / 9)}.${i % 9}`, now + 200 + i);
    expect(locked).toBe(true);
    expect(lockedOut("198.51.100.2", now + 400)).toBe(true);
  });

  it("counts the week's wrong tries for Settings, and keeps no address as it was", async () => {
    const now = Date.now();
    await recordFailure(t.db, "203.0.113.7", now - 8 * 86_400_000);
    await recordFailure(t.db, "203.0.113.7", now - 2 * 86_400_000);
    await recordFailure(t.db, "198.51.100.2", now);
    await recordFailure(t.db, "198.51.100.2", now);
    expect(await recentFailures(t.db, now)).toBe(3);
    const keys = (await t.db.$client.execute("SELECT key, value FROM meta")).rows.map((r) => `${r.key}=${r.value}`);
    expect(keys.join(" ")).not.toContain("198.51.100.2");
    // Old days and finished windows are pruned.
    expect(keys.filter((k) => k.startsWith("unlock:day:"))).toHaveLength(2);
  });

  it("still slows guessing on this server when the database can't be reached", () => {
    const now = Date.now();
    for (let i = 0; i < MAX_PER_ADDRESS; i++) expect(recordFailureHere("203.0.113.7", now + i)).toBe(false);
    expect(recordFailureHere("203.0.113.7", now + 20)).toBe(true);
    expect(lockedOut("203.0.113.7", now + 21)).toBe(true);
  });
});

describe("unlocking from two places", () => {
  it("turns away the guessing address but lets the owner in from another", async () => {
    vi.stubEnv("APP_PASSWORD", "pw");
    vi.stubEnv("TOTP_SECRET", "");
    const { POST } = await import("@/app/unlock/route");
    const unlock = (password: string, ip: string) => {
      const body = new FormData();
      body.set("password", password);
      return POST(new Request("http://localhost/unlock", { method: "POST", body, headers: { "x-forwarded-for": ip } }));
    };
    const tries = await Promise.all(Array.from({ length: MAX_PER_ADDRESS + 1 }, () => unlock("wrong", "203.0.113.9")));
    expect(tries.map((r) => r.status)).toContain(429);
    // Even the right password waits at the locked address.
    expect((await unlock("pw", "203.0.113.9")).status).toBe(429);
    const owner = await unlock("pw", "198.51.100.20");
    expect(owner.status).toBe(303);
    expect(owner.headers.get("set-cookie")).toContain("tutor_session=");
  }, 20_000);
});
