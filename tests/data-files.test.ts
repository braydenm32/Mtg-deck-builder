import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The big data files on Vercel: not on disk, fetched by content hash (src/lib/data-files.ts).
const bytes = Buffer.from("not really an artwork index");
const sha = crypto.createHash("sha256").update(bytes).digest("hex");
const rel = `vibe-data/test-${process.pid}-${Date.now()}.bin`;

async function load() {
  vi.resetModules();
  return import("@/lib/data-files");
}

describe("server data files", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(path.join(os.tmpdir(), "server-data", sha), { force: true });
  });

  it("reads a file that's on disk without fetching", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { dataFile } = await load();
    expect((await dataFile("package.json")).toString()).toContain('"name"');
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetches from production, then the commit on GitHub, and checks the contents", async () => {
    vi.stubEnv("SERVER_DATA_FILES", JSON.stringify({ [rel]: sha }));
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "tutor.example.app");
    vi.stubEnv("VERCEL_GIT_REPO_OWNER", "me");
    vi.stubEnv("VERCEL_GIT_REPO_SLUG", "repo");
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "abc123");
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        // Production has a different file at that name; GitHub has the right one.
        if (url.startsWith("https://tutor.example.app/")) return new Response(Buffer.from("old contents"));
        return new Response(bytes);
      }),
    );
    const { dataFile, staticPath } = await load();
    const [a, b] = await Promise.all([dataFile(rel), dataFile(rel)]);
    expect(a.equals(bytes)).toBe(true);
    expect(b.equals(bytes)).toBe(true);
    expect(urls).toEqual([`https://tutor.example.app${staticPath(rel, sha)}`, `https://raw.githubusercontent.com/me/repo/abc123/${rel}`]);
    // Kept in /tmp: a fresh instance of the module doesn't fetch again.
    const again = await load();
    expect((await again.dataFile(rel)).equals(bytes)).toBe(true);
    expect(urls).toHaveLength(2);
  });

  it("fails when nothing has it, and tries again next time", async () => {
    vi.stubEnv("SERVER_DATA_FILES", JSON.stringify({ [rel]: sha }));
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "tutor.example.app");
    let up = false;
    vi.stubGlobal("fetch", vi.fn(async () => (up ? new Response(bytes) : new Response("nope", { status: 404 }))));
    const { dataFile } = await load();
    await expect(dataFile(rel)).rejects.toThrow(/404/);
    up = true;
    expect((await dataFile(rel)).equals(bytes)).toBe(true);
  });

  it("says a file is missing when it isn't listed", async () => {
    const { dataFile } = await load();
    await expect(dataFile("vibe-data/nothing-here.bin")).rejects.toThrow(/missing/);
  });
});
