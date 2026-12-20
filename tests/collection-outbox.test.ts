import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SERVER_TRIES } from "@/lib/offline/deck-edits";
import { collectionOutcome, type CollectionWrite, type NewCollectionWrite } from "@/lib/offline/collection-outbox";

// useCollectionOutbox outside a component: read the store's snapshot directly.
vi.mock("react", () => ({ useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() }));

describe("collection changes kept on the device", () => {
  it("waits when the app can't be reached, tries a server fault again, and drops what's done or can never work", () => {
    const patch = { method: "PATCH" as const };
    const add = { method: "POST" as const };
    expect(collectionOutcome(patch, "network")).toBe("wait");
    expect(collectionOutcome(patch, 503)).toBe("error");
    expect(collectionOutcome(patch, 500)).toBe("error");
    expect(collectionOutcome(patch, 401)).toBe("locked");
    expect(collectionOutcome(patch, 200, true)).toBe("locked");
    expect(collectionOutcome(patch, 200)).toBe("done");
    // A change to a stack that's gone since has nothing left to do.
    expect(collectionOutcome(patch, 404)).toBe("done");
    expect(collectionOutcome(add, 404)).toBe("failed");
    expect(collectionOutcome(add, 400)).toBe("failed");
    // Changed on another device first.
    expect(collectionOutcome(patch, 409)).toBe("failed");
  });
});

/*
 * The collection outbox's send loop (src/lib/offline/collection-outbox.ts) with a fake fetch and a
 * fake localStorage.
 */

type Outbox = typeof import("@/lib/offline/collection-outbox");
let outbox: Outbox;
let store: Map<string, string>;
let answers: (url: string, init: RequestInit) => Response | Promise<Response>;
const calls: { url: string; method: string; key: string | null; body?: Record<string, unknown> }[] = [];
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const offline = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(async () => {
  store = new Map();
  calls.length = 0;
  answers = () => json(200);
  const target = new EventTarget();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", key: new Headers(init.headers).get("Idempotency-Key"), body: init.body ? JSON.parse(String(init.body)) : undefined });
    return answers(url, init);
  });
  vi.resetModules();
  outbox = await import("@/lib/offline/collection-outbox");
});
afterEach(() => vi.unstubAllGlobals());

const queued = () => JSON.parse(store.get("tutor-collection-outbox-v1") ?? "[]") as CollectionWrite[];
const failed = () => outbox.useCollectionOutbox().failed;
const count = (id: number, quantity: number, seen?: string): NewCollectionWrite => ({ label: `${quantity} of #${id}`, url: `/api/collection/items/${id}`, method: "PATCH", body: { quantity, ...(seen ? { seen } : {}) } });
const add = (): NewCollectionWrite => ({ label: "Add Sol Ring", url: "/api/collection/items", method: "POST", body: { source: "scanner", cards: [] } });
async function queue(...w: NewCollectionWrite[]) {
  const keys = outbox.queueCollectionWrites(w);
  await outbox.flushCollectionOutbox();
  return keys;
}

describe("the collection outbox's send loop", () => {
  it("sends each write with its key, and the same key when it's sent again", async () => {
    answers = offline;
    const r = await outbox.sendOrQueue(add());
    expect(r.queued).toBe(true);
    await outbox.flushCollectionOutbox();
    const key = (r as { key: string }).key;
    // The first try (whose answer may have been lost) and the queued copy carry one key.
    expect(calls.map((c) => c.key)).toEqual([key, key]);
    expect(queued().map((w) => w.key)).toEqual([key]);

    answers = () => json(201, { added: [{ itemId: 4 }] });
    expect(await outbox.flushCollectionOutbox()).toBe(1);
    expect(calls.at(-1)).toMatchObject({ url: "/api/collection/items", method: "POST", key });
    expect(outbox.sentAnswer(key)).toEqual({ added: [{ itemId: 4 }] });
    expect(queued()).toEqual([]);
  });

  it("keeps writes made with no signal, in order, without counting that against them", async () => {
    answers = offline;
    await queue(count(1, 3));
    await queue(count(2, 5));
    expect(queued().map((w) => [w.url, w.tries])).toEqual([
      ["/api/collection/items/1", undefined],
      ["/api/collection/items/2", undefined],
    ]);
    answers = () => json(200, {});
    calls.length = 0;
    expect(await outbox.flushCollectionOutbox()).toBe(2);
    expect(calls.map((c) => c.url)).toEqual(["/api/collection/items/1", "/api/collection/items/2"]);
  });

  it("tries a write the server keeps failing on a few times, then lists it as not saved so the rest go", async () => {
    answers = (url) => (url.endsWith("/1") ? json(500, { error: "Something went wrong on the server. Try again." }) : json(200, {}));
    const [stuck] = await queue(count(1, 3));
    await queue(count(2, 5));
    expect(queued().map((w) => [w.url, w.tries])).toEqual([
      ["/api/collection/items/1", 2],
      ["/api/collection/items/2", undefined],
    ]);
    for (let i = 2; i < MAX_SERVER_TRIES - 1; i++) await outbox.flushCollectionOutbox();
    expect(queued()[0].tries).toBe(MAX_SERVER_TRIES - 1);

    expect(await outbox.flushCollectionOutbox()).toBe(1);
    expect(calls.filter((c) => c.url.endsWith("/1"))).toHaveLength(MAX_SERVER_TRIES);
    expect(calls.at(-1)?.url).toBe("/api/collection/items/2");
    expect(queued()).toEqual([]);
    expect(failed().map((w) => [w.key, w.reason])).toEqual([[stuck, "server"]]);
  });

  it("drops a write the server turns down for good, and lists it with why", async () => {
    answers = (url) => (url.endsWith("/1") ? json(409, { error: "It was changed on another device." }) : json(422, { added: [], unmatched: [{ index: 0, reason: "?" }] }));
    const [stale] = await queue(count(1, 3, "u0"));
    const [bad] = await queue(add());
    expect(queued()).toEqual([]);
    expect(failed().map((w) => [w.key, w.reason])).toEqual([
      [stale, "changed"],
      [bad, "refused"],
    ]);
    outbox.dismissCollectionFailed([stale]);
    expect(failed().map((w) => w.key)).toEqual([bad]);
  });

  it("moves later writes to a stack on past this device's own: queued ones, and ones from a page that hasn't redrawn", async () => {
    // Offline, + is tapped twice on a page that shows the stack at u0.
    answers = offline;
    await queue(count(1, 3, "u0"));
    await queue(count(1, 4, "u0"));
    let n = 0;
    answers = (_url, init) => json(200, { id: 1, quantity: JSON.parse(String(init.body)).quantity, updatedAt: `u${++n}` });
    calls.length = 0;
    expect(await outbox.flushCollectionOutbox()).toBe(2);
    // The second was made on top of the first, so it goes as having seen what the first left.
    expect(calls.map((c) => c.body?.seen)).toEqual(["u0", "u1"]);

    // Online now, the page still shows u0 until it redraws: the next tap goes as seeing u2.
    const r = await outbox.sendOrQueue(count(1, 5, "u0"));
    expect(r).toMatchObject({ queued: false, ok: true });
    expect(calls.at(-1)?.body?.seen).toBe("u2");
    // Once the page shows u3 it's used as it is; so is a value from another device it hasn't seen.
    await outbox.sendOrQueue(count(1, 6, "u3"));
    expect(calls.at(-1)?.body?.seen).toBe("u3");
    await outbox.sendOrQueue(count(1, 7, "laptop"));
    expect(calls.at(-1)?.body?.seen).toBe("laptop");
    // Another stack isn't affected.
    await outbox.sendOrQueue(count(2, 1, "u0"));
    expect(calls.at(-1)?.body?.seen).toBe("u0");
  });

  it("counts a move that joined another stack as this device's own change to that stack", async () => {
    // Offline: move stack 1's copies into a box where stack 2 already is (page shows 2 at v0), then tag stack 2.
    answers = offline;
    await queue({ label: "Move", url: "/api/collection/items/1", method: "PATCH", body: { location: "Box 2" } });
    await queue({ label: "Tag", url: "/api/collection/items/2", method: "PATCH", body: { tags: ["cube"], seen: "v0" } });
    answers = (url) => (url.endsWith("/1") ? json(200, { id: 2, quantity: 3, updatedAt: "v1", from: null, joined: "v0" }) : json(200, { id: 2, updatedAt: "v2" }));
    calls.length = 0;
    expect(await outbox.flushCollectionOutbox()).toBe(2);
    expect(calls.map((c) => c.body?.seen)).toEqual([undefined, "v1"]);
    // A move into an empty place (no `joined`) leaves other stacks alone.
    answers = offline;
    await queue({ label: "Move", url: "/api/collection/items/3", method: "PATCH", body: { location: "Box 9" } });
    await queue({ label: "Tag", url: "/api/collection/items/4", method: "PATCH", body: { tags: ["x"], seen: "w0" } });
    answers = (url) => (url.endsWith("/3") ? json(200, { id: 3, updatedAt: "w1", from: null }) : json(200, { id: 4, updatedAt: "w2" }));
    calls.length = 0;
    await outbox.flushCollectionOutbox();
    expect(calls.map((c) => c.body?.seen)).toEqual([undefined, "w0"]);
  });

  it("waits behind a write already queued, so it can't overtake it", async () => {
    answers = offline;
    await queue(count(1, 3));
    answers = () => json(200, {});
    calls.length = 0;
    const r = await outbox.sendOrQueue(count(1, 4));
    expect(r.queued).toBe(true);
    await outbox.flushCollectionOutbox();
    expect(calls.map((c) => c.body?.quantity)).toEqual([3, 4]);
  });
});
