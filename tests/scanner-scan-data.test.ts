import { afterEach, describe, expect, it, vi } from "vitest";
import { dropOldVersions, keptFile, type Manifest, PIECE, roomyConnection } from "@/components/scanner/scan-data";

/** Cache Storage, as far as scan-data.ts uses it. */
class FakeCache {
  readonly entries = new Map<string, Uint8Array>();
  private key(r: RequestInfo | URL) {
    const u = new URL(typeof r === "string" ? r : r instanceof URL ? r.href : r.url, "http://app.test");
    return u.pathname + u.search;
  }
  async match(r: RequestInfo | URL) {
    const b = this.entries.get(this.key(r));
    return b ? new Response(b.slice()) : undefined;
  }
  async put(r: RequestInfo | URL, res: Response) {
    this.entries.set(this.key(r), new Uint8Array(await res.arrayBuffer()));
  }
  async delete(r: RequestInfo | URL) {
    return this.entries.delete(this.key(r));
  }
  async keys() {
    return [...this.entries.keys()].map((k) => new Request(`http://app.test${k}`));
  }
}

/** A file served with HTTP ranges; `failAfter` cuts the connection after that many requests. */
function server(file: Uint8Array, opts: { ranges?: boolean; failAfter?: number } = {}) {
  const asked: string[] = [];
  const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    asked.push(range ?? "whole");
    if (opts.failAfter !== undefined && asked.length > opts.failAfter) throw new TypeError("Failed to fetch");
    if (!range || opts.ranges === false) return new Response(file.slice());
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range)!.map(Number);
    return new Response(file.slice(from, to + 1), { status: 206 });
  });
  return { fetchImpl, asked };
}

const fileOf = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) % 251);

describe("the fast-scanning files on the phone", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("downloads in pieces, keeps the whole file, and drops the pieces", async () => {
    const file = fileOf(PIECE * 2 + 1234);
    const { fetchImpl, asked } = server(file);
    vi.stubGlobal("fetch", fetchImpl);
    const cache = new FakeCache();
    let counted = 0;
    const buf = await keptFile(cache as unknown as Cache, "/scan-data/aa/art-index.bin", file.length, (n) => (counted += n));
    expect(Buffer.from(buf).equals(Buffer.from(file))).toBe(true);
    expect(asked).toHaveLength(3);
    expect(counted).toBe(file.length);
    expect([...cache.entries.keys()]).toEqual(["/scan-data/aa/art-index.bin"]);
    // Next time it comes from the device.
    await keptFile(cache as unknown as Cache, "/scan-data/aa/art-index.bin", file.length, () => {});
    expect(asked).toHaveLength(3);
  });

  it("carries on where a download cut short stopped", async () => {
    const file = fileOf(PIECE * 2 + 10);
    const cache = new FakeCache();
    const first = server(file, { failAfter: 2 });
    vi.stubGlobal("fetch", first.fetchImpl);
    await expect(keptFile(cache as unknown as Cache, "/scan-data/aa/art-index.bin", file.length, () => {})).rejects.toThrow();
    expect(cache.entries.size).toBe(2); // the two pieces that arrived
    const second = server(file);
    vi.stubGlobal("fetch", second.fetchImpl);
    const buf = await keptFile(cache as unknown as Cache, "/scan-data/aa/art-index.bin", file.length, () => {});
    expect(Buffer.from(buf).equals(Buffer.from(file))).toBe(true);
    expect(second.asked).toEqual([`bytes=${2 * PIECE}-${file.length - 1}`]);
  });

  it("takes the whole file from a server that doesn't do ranges", async () => {
    const file = fileOf(PIECE + 99);
    const { fetchImpl, asked } = server(file, { ranges: false });
    vi.stubGlobal("fetch", fetchImpl);
    const buf = await keptFile(new FakeCache() as unknown as Cache, "/scan-data/bb/art-cards.bin", file.length, () => {});
    expect(Buffer.from(buf).equals(Buffer.from(file))).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("drops only files the manifest no longer names, keeping the current reader", async () => {
    const cache = new FakeCache();
    const m: Manifest = {
      version: "v2",
      base: "/scan-data/",
      ocr: "/scan-data/r2/ocr/",
      net: { path: "n1/art-net.bin", bytes: 1 },
      index: { path: "i2/art-index.bin", bytes: 1 },
      cards: { path: "c2/art-cards.bin", bytes: 1 },
    };
    for (const k of ["/scan-data/manifest.json", "/scan-data/n1/art-net.bin", "/scan-data/i1/art-index.bin", "/scan-data/i2/art-index.bin", "/scan-data/c1/art-cards.bin", "/scan-data/c2/art-cards.bin", "/scan-data/c3/art-cards.bin?piece=0", "/scan-data/r1/ocr/worker.min.js", "/scan-data/r2/ocr/worker.min.js", "/other/thing"]) {
      cache.entries.set(k, new Uint8Array(1));
    }
    await dropOldVersions(cache as unknown as Cache, m);
    expect([...cache.entries.keys()].sort()).toEqual(["/other/thing", "/scan-data/c2/art-cards.bin", "/scan-data/i2/art-index.bin", "/scan-data/manifest.json", "/scan-data/n1/art-net.bin", "/scan-data/r2/ocr/worker.min.js"]);
  });

  it("downloads unasked only on Wi-Fi or similar, never on a data saver", () => {
    const on = (connection: object | undefined) => vi.stubGlobal("navigator", { connection });
    on({ type: "wifi" });
    expect(roomyConnection()).toBe(true);
    on({ type: "cellular", effectiveType: "4g" });
    expect(roomyConnection()).toBe(false);
    on({ effectiveType: "4g" });
    expect(roomyConnection()).toBe(true);
    on({ type: "wifi", saveData: true });
    expect(roomyConnection()).toBe(false);
    on(undefined); // iPhones say nothing
    expect(roomyConnection()).toBe(false);
  });
});
