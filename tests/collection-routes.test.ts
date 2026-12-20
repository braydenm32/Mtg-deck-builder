import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { collectionEvents, collectionItems, requestKeys, wants } from "@/db/schema";
import { addPrinting, setItemTags } from "@/lib/collection/service";
import { POST as addItems } from "@/app/api/collection/items/route";
import { PATCH as patchItem } from "@/app/api/collection/items/[id]/route";
import { POST as sellItem } from "@/app/api/collection/items/[id]/sell/route";
import { POST as scanInto } from "@/app/api/scan/into/route";
import { seededDb } from "./helpers";

// useCollectionOutbox outside a component: read the store's snapshot directly.
vi.mock("react", () => ({ useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() }));

/*
 * The collection writes the device sends (the card page's StackEditor and the scanner, through
 * src/lib/offline/collection-outbox.ts), through the real route handlers against a real database:
 * a repeat with the same Idempotency-Key does nothing more, and a change made on an out-of-date
 * view of a stack is turned down, but never one this device made on top of its own last change.
 */

const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
const SOL_ORACLE = "6ad8011d-3471-4369-9d68-b264cc027487";

const g = globalThis as unknown as { __mtgDb?: Promise<Db> };
let db: Db;
let cleanup: () => void;
let id: number;
beforeEach(async () => {
  ({ db, cleanup } = await seededDb());
  g.__mtgDb = Promise.resolve(db);
  id = (await addPrinting(db, { scryfallId: SOL, quantity: 2 }, { source: "manual" })).itemId;
});
afterEach(() => {
  delete g.__mtgDb;
  vi.unstubAllGlobals();
  cleanup();
});

/** Call the route a URL names, as fetch would. */
async function route(url: string, init: RequestInit): Promise<Response> {
  const req = new Request(`http://localhost${url}`, init);
  if (url === "/api/collection/items") return addItems(req);
  if (url === "/api/scan/into") return scanInto(req);
  const m = url.match(/^\/api\/collection\/items\/(\d+)(\/sell)?$/);
  if (!m) throw new Error(`No route for ${url}`);
  const params = { params: Promise.resolve({ id: m[1] }) };
  return m[2] ? sellItem(req, params) : patchItem(req, params);
}
const send = (url: string, method: string, body: unknown, key?: string) =>
  route(url, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) } });

const stack = async () => (await db.select().from(collectionItems).where(eq(collectionItems.id, id)))[0];
const scanned = { source: "scanner", cards: [{ scryfallId: SOL, quantity: 1, finish: "nonfoil" }] };

describe("a write sent twice with the same key", () => {
  it("adds a scanned copy once, and answers the repeat as before", async () => {
    const first = await send("/api/collection/items", "POST", scanned, "scan-1");
    const again = await send("/api/collection/items", "POST", scanned, "scan-1");
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    const rows = await db.select().from(collectionItems).where(eq(collectionItems.source, "scanner"));
    expect(rows.map((r) => r.quantity)).toEqual([1]);
    // A new key is a new copy.
    await send("/api/collection/items", "POST", scanned, "scan-2");
    expect((await db.select().from(collectionItems).where(eq(collectionItems.source, "scanner")))[0].quantity).toBe(2);
  });

  it("records a sale once", async () => {
    const sale = { count: 1, priceUsd: 2, note: "" };
    expect((await send(`/api/collection/items/${id}/sell`, "POST", sale, "sell-1")).status).toBe(200);
    expect((await send(`/api/collection/items/${id}/sell`, "POST", sale, "sell-1")).status).toBe(200);
    expect((await stack()).quantity).toBe(1);
    expect(await db.select().from(collectionEvents).where(eq(collectionEvents.kind, "sold"))).toHaveLength(1);
  });

  it("moves copies once", async () => {
    await send(`/api/collection/items/${id}`, "PATCH", { location: "Binder 1", moveQuantity: 1 }, "move-1");
    await send(`/api/collection/items/${id}`, "PATCH", { location: "Binder 1", moveQuantity: 1 }, "move-1");
    const rows = await db.select().from(collectionItems).orderBy(collectionItems.id);
    expect(rows.map((r) => [r.location, r.quantity])).toEqual([
      ["", 1],
      ["Binder 1", 1],
    ]);
  });

  it("puts a scanned card on the want list once", async () => {
    await send("/api/scan/into", "POST", { kind: "wants", oracleId: SOL_ORACLE }, "want-1");
    await send("/api/scan/into", "POST", { kind: "wants", oracleId: SOL_ORACLE }, "want-1");
    expect((await db.select().from(wants))[0]?.quantity).toBe(1);
  });

  it("keeps the key with the work, and doesn't keep it after a fault on the server", async () => {
    await send(`/api/collection/items/${id}`, "PATCH", { quantity: 4 }, "count-1");
    expect(await db.select().from(requestKeys)).toMatchObject([{ key: "count-1", status: 200 }]);
    // A database fault answers 500 (so the device tries again later), not a refusal.
    const fault = () => {
      throw new Error("database is locked");
    };
    const broken = new Proxy(db, {
      get: (t, p) => (p === "select" || p === "batch" || p === "transaction" ? fault : Reflect.get(t, p)),
    });
    g.__mtgDb = Promise.resolve(broken as Db);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await send("/api/collection/items", "POST", scanned, "scan-9")).status).toBe(500);
    expect((await send(`/api/collection/items/${id}`, "PATCH", { quantity: 5 }, "count-2")).status).toBe(500);
    expect((await send(`/api/collection/items/${id}/sell`, "POST", { count: 1, priceUsd: null }, "sell-9")).status).toBe(500);
    g.__mtgDb = Promise.resolve(db);
    expect((await db.select().from(requestKeys)).map((k) => k.key)).toEqual(["count-1"]);
  });
});

describe("a change made on an out-of-date view of a stack", () => {
  it("is saved when the stack is as the device saw it", async () => {
    const seen = (await stack()).updatedAt!;
    const res = await send(`/api/collection/items/${id}`, "PATCH", { quantity: 5, seen });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id, quantity: 5 });
    expect(body.updatedAt).not.toBe(seen);
  });

  it("is turned down when the stack changed since, and nothing changes", async () => {
    const seen = (await stack()).updatedAt!;
    await new Promise((r) => setTimeout(r, 2));
    await setItemTags(db, id, ["cube"]); // another device
    const now = await stack();
    for (const body of [{ quantity: 5, seen }, { tags: ["lent"], seen }, { purchasePrice: 3, seen }, { quantity: 0, seen }]) {
      const res = await send(`/api/collection/items/${id}`, "PATCH", body);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ item: { id, quantity: 2, tags: ["cube"] } });
    }
    expect(await stack()).toEqual(now);
    // Even when it happens to ask for what the stack has now.
    expect((await send(`/api/collection/items/${id}`, "PATCH", { tags: ["cube"], seen })).status).toBe(409);
    // Moves and sales say what they saw too, but aren't turned down for it.
    expect((await send(`/api/collection/items/${id}`, "PATCH", { location: "Box 2", seen })).status).toBe(200);
  });
});

describe("the card page's stepper, through the outbox and the real routes", () => {
  let outbox: typeof import("@/lib/offline/collection-outbox");
  let lose: ((url: string) => boolean) | undefined;
  let offline = false;
  beforeEach(async () => {
    const store = new Map<string, string>();
    const target = new EventTarget();
    vi.stubGlobal("window", {
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    vi.stubGlobal("navigator", {});
    lose = undefined;
    offline = false;
    // `offline`: nothing reaches the server. `lose`: the server does the work, and its answer is
    // dropped on the way back, as a bad signal would.
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (offline) throw new TypeError("Failed to fetch");
      const res = await route(url, init);
      if (lose?.(url)) throw new TypeError("Failed to fetch");
      return res;
    });
    vi.resetModules();
    outbox = await import("@/lib/offline/collection-outbox");
  });

  /** A tap's save, as StackEditor sends it: the count, and the stack's updatedAt as the page shows it. */
  const tap = (quantity: number, seen: string) => outbox.sendOrQueue({ label: `${quantity}`, url: `/api/collection/items/${id}`, method: "PATCH", body: { quantity, seen } });

  it("saves quick taps one after another while the page still shows the old stack", async () => {
    const page = (await stack()).updatedAt!;
    for (const n of [3, 4, 5, 4]) expect(await tap(n, page)).toMatchObject({ queued: false, ok: true, status: 200 });
    expect((await stack()).quantity).toBe(4);
  });

  it("turns down a tap from a page that's behind another device's change", async () => {
    const page = (await stack()).updatedAt!;
    await new Promise((r) => setTimeout(r, 2));
    await setItemTags(db, id, ["cube"]); // the laptop
    expect(await tap(3, page)).toMatchObject({ queued: false, ok: false, status: 409 });
    expect((await stack()).quantity).toBe(2);
    // Redrawn, the page shows the laptop's change and the next tap goes through.
    expect(await tap(3, (await stack()).updatedAt!)).toMatchObject({ ok: true });
  });

  it("keeps taps made offline, sends them in order, and turns down the lot if another device got there first", async () => {
    const page = (await stack()).updatedAt!;
    offline = true;
    for (const n of [3, 4]) expect((await tap(n, page)).queued).toBe(true);
    await outbox.flushCollectionOutbox();
    offline = false;
    expect(await outbox.flushCollectionOutbox()).toBe(2);
    expect((await stack()).quantity).toBe(4);
    expect(outbox.useCollectionOutbox().failed).toEqual([]);

    // Offline again, two more taps; meanwhile the laptop changes the count.
    const later = (await stack()).updatedAt!;
    offline = true;
    for (const n of [5, 6]) expect((await tap(n, later)).queued).toBe(true);
    await outbox.flushCollectionOutbox();
    await new Promise((r) => setTimeout(r, 2));
    await db.update(collectionItems).set({ quantity: 9 }).where(eq(collectionItems.id, id));
    offline = false;
    expect(await outbox.flushCollectionOutbox()).toBe(0);
    expect((await stack()).quantity).toBe(9);
    expect(outbox.useCollectionOutbox().failed.map((w) => [w.label, w.reason])).toEqual([
      ["5", "changed"],
      ["6", "changed"],
    ]);
  });

  it("tags a stack that copies moved into while offline, as this device's own change", async () => {
    const other = (await addPrinting(db, { scryfallId: SOL, quantity: 1, location: "Box 2" }, { source: "manual" })).itemId;
    const shown = (await db.select().from(collectionItems).where(eq(collectionItems.id, other)))[0].updatedAt!;
    offline = true;
    await outbox.sendOrQueue({ label: "Move", url: `/api/collection/items/${id}`, method: "PATCH", body: { location: "Box 2" } });
    await new Promise((r) => setTimeout(r, 2));
    await outbox.sendOrQueue({ label: "Tag", url: `/api/collection/items/${other}`, method: "PATCH", body: { tags: ["cube"], seen: shown } });
    await outbox.flushCollectionOutbox();
    offline = false;
    expect(await outbox.flushCollectionOutbox()).toBe(2);
    expect(outbox.useCollectionOutbox().failed).toEqual([]);
    const [row] = await db.select().from(collectionItems).where(eq(collectionItems.id, other));
    expect(row).toMatchObject({ quantity: 3, tags: ["cube"] });
  });

  it("doesn't add a copy twice when the answer to a scan is lost", async () => {
    lose = (url) => url === "/api/collection/items";
    const r = await outbox.sendOrQueue({ label: "Add Sol Ring", url: "/api/collection/items", method: "POST", body: scanned });
    expect(r.queued).toBe(true);
    await outbox.flushCollectionOutbox();
    lose = undefined;
    expect(await outbox.flushCollectionOutbox()).toBe(1);
    const rows = await db.select().from(collectionItems).where(eq(collectionItems.source, "scanner"));
    expect(rows.map((x) => x.quantity)).toEqual([1]);
  });

  it("doesn't turn down the next tap when the answer to the last one was lost", async () => {
    const page = (await stack()).updatedAt!;
    lose = () => true;
    expect((await tap(3, page)).queued).toBe(true); // the server saved 3; the answer never came
    await outbox.flushCollectionOutbox();
    expect((await tap(4, page)).queued).toBe(true);
    lose = undefined;
    expect(await outbox.flushCollectionOutbox()).toBe(2);
    expect((await stack()).quantity).toBe(4);
    expect(outbox.useCollectionOutbox().failed).toEqual([]);
  });
});
