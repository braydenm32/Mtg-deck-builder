import { afterEach, describe, expect, it, vi } from "vitest";
import { fromScheduler } from "@/lib/cron";

const req = (headers: Record<string, string>) => new Request("https://app.example/api/cron/prices", { headers });

describe("who may start a scheduled job", () => {
  it("only a call that carries the key", () => {
    expect(fromScheduler(req({ authorization: "Bearer s3cret-key" }), "s3cret-key")).toBe(true);
    expect(fromScheduler(req({ authorization: "Bearer wrong" }), "s3cret-key")).toBe(false);
    expect(fromScheduler(req({ authorization: "s3cret-key" }), "s3cret-key")).toBe(false);
    expect(fromScheduler(req({}), "s3cret-key")).toBe(false);
  });

  it("nobody when no key is set, whatever the call says it is", () => {
    // Before, a call that named itself Vercel's scheduler got in when CRON_SECRET wasn't set.
    expect(fromScheduler(req({ "user-agent": "vercel-cron/1.0" }), undefined)).toBe(false);
    expect(fromScheduler(req({ "user-agent": "vercel-cron/1.0" }), "")).toBe(false);
    expect(fromScheduler(req({ authorization: "Bearer " }), "")).toBe(false);
    expect(fromScheduler(req({ "user-agent": "vercel-cron/1.0" }), "s3cret-key")).toBe(false);
  });
});

describe("the scheduled routes", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("turn away a call without the key before touching the database", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const prices = await import("@/app/api/cron/prices/route");
    const cards = await import("@/app/api/cron/cards/route");
    const backup = await import("@/app/api/cron/backup/route");
    for (const route of [prices, cards, backup]) {
      expect((await route.GET(req({ "user-agent": "vercel-cron/1.0" }))).status).toBe(401);
    }
    vi.stubEnv("CRON_SECRET", "s3cret-key");
    for (const route of [prices, cards, backup]) {
      expect((await route.GET(req({ "user-agent": "vercel-cron/1.0" }))).status).toBe(401);
      expect((await route.GET(req({ authorization: "Bearer nope" }))).status).toBe(401);
    }
  });
});
