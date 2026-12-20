import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SERVER_TRIES, type NewDeckEdit } from "@/lib/offline/deck-edits";

// useOutbox outside a component: read the store's snapshot directly.
vi.mock("react", () => ({ useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() }));

/*
 * The deck outbox's send loop (src/lib/offline/outbox.ts) with a fake fetch and a fake
 * localStorage: what it does with each kind of answer.
 */

type Outbox = typeof import("@/lib/offline/outbox");
let outbox: Outbox;
let store: Map<string, string>;
let answers: (url: string, init: RequestInit) => Response | Promise<Response>;
const calls: { url: string; method: string; body?: unknown }[] = [];

const card = { oracleId: "o-sol", name: "Sol Ring", board: "main", locked: false, acquire: null };
const add = (oracleId: string): NewDeckEdit => ({ kind: "add", deckId: 7, oracleId, name: oracleId, board: "main" });
const remove = (rowId: number): NewDeckEdit => ({ kind: "remove", deckId: 7, rowId, card });
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(async () => {
  store = new Map();
  calls.length = 0;
  answers = () => json(201);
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
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    return answers(url, init);
  });
  // A fresh module each time: the outbox keeps its state (failed list, sent list) in the module.
  vi.resetModules();
  outbox = await import("@/lib/offline/outbox");
});
afterEach(() => vi.unstubAllGlobals());

const queued = () => JSON.parse(store.get("tutor-outbox-v1") ?? "[]") as { key: string; tries?: number; kind: string }[];
/** Queue an edit and wait for the send it starts. */
async function queue(e: NewDeckEdit) {
  const key = outbox.queueDeckEdit(e);
  await outbox.flushOutbox();
  return key;
}

describe("the deck outbox's send loop", () => {
  it("sends an edit and forgets it once the server has it", async () => {
    let sent: unknown;
    window.addEventListener("tutor-outbox-sent", (e) => (sent = (e as CustomEvent).detail));
    await queue(add("o-cult"));
    expect(calls).toEqual([{ url: "/api/decks/7/cards", method: "POST", body: { oracleId: "o-cult", board: "main" } }]);
    expect(queued()).toEqual([]);
    expect(outbox.queuedCount()).toBe(0);
    expect(sent).toEqual({ gen: 1, decks: [7] });
  });

  it("keeps edits made with no signal, in order, and sends them when it's back", async () => {
    answers = () => Promise.reject(new TypeError("Failed to fetch"));
    await queue(add("o-cult"));
    await queue(remove(3));
    expect(queued().map((e) => e.kind)).toEqual(["add", "remove"]);
    // Waiting on the network doesn't count against the edit.
    expect(queued()[0].tries).toBeUndefined();

    answers = (url, init) => (init.method === "DELETE" ? json(200, { removed: { id: 3, deckId: 7, oracleId: "o-sol", board: "main" } }) : json(201));
    calls.length = 0;
    expect(await outbox.flushOutbox()).toBe(2);
    expect(calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(queued()).toEqual([]);
  });

  it("tries an edit the server keeps failing on a few times, then lists it as not saved so the rest go", async () => {
    answers = (url) => (url.endsWith("/cards") ? json(500, { error: "Something went wrong on the server. Try again." }) : json(200, { removed: { id: 3, deckId: 7, oracleId: "o-sol", board: "main" } }));
    const stuck = await queue(add("o-bug"));
    await queue(remove(3));
    // Two tries so far: the remove waits behind the add.
    expect(queued().map((e) => [e.kind, e.tries])).toEqual([
      ["add", 2],
      ["remove", undefined],
    ]);
    expect(calls.every((c) => c.method === "POST")).toBe(true);
    for (let i = 2; i < MAX_SERVER_TRIES - 1; i++) await outbox.flushOutbox();
    expect(queued()[0].tries).toBe(MAX_SERVER_TRIES - 1);

    // The last try: the add is given up and listed, and the remove behind it goes.
    expect(await outbox.flushOutbox()).toBe(1);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(MAX_SERVER_TRIES);
    expect(calls.at(-1)?.method).toBe("DELETE");
    expect(queued()).toEqual([]);
    expect(snapshotFailed().map((e) => e.key)).toEqual([stuck]);
  });

  it("drops an edit the server turns down for good, and lists it", async () => {
    answers = () => json(404, { error: "Card not found" });
    const key = await queue(add("o-gone"));
    expect(queued()).toEqual([]);
    expect(snapshotFailed().map((e) => e.key)).toEqual([key]);
    // A remove of a row that's already gone did what was asked: it isn't listed.
    await queue(remove(9));
    expect(snapshotFailed()).toHaveLength(1);
    outbox.dismissFailed();
    expect(snapshotFailed()).toEqual([]);
  });
});

describe("undoing an add", () => {
  it("removes the new row once the add has been sent, without cutting the card", async () => {
    answers = (url, init) => (init.method === "POST" ? json(201, { ok: true, rowId: 42, before: null, wasCut: false }) : json(200, { removed: { id: 42 } }));
    const key = await queue(add("o-cult"));
    expect(outbox.undoDeckEdit(key)).toBe(true);
    await outbox.flushOutbox();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/decks/7/cards", "DELETE /api/decks/7/cards/42?cut=0"]);
    expect(queued()).toEqual([]);
  });

  it("puts a suggestion it took back where it was", async () => {
    const before = { id: 9, deckId: 7, oracleId: "o-cult", quantity: 1, board: "upgrade", role: "ramp", acquire: null, collectionItemId: null, locked: false, addedBy: "builder", score: 3, synergy: null, reason: "Upgrade" };
    answers = (url, init) => (url.endsWith("/cards") ? json(201, { ok: true, rowId: 9, before, wasCut: false }) : init.method === "DELETE" ? json(200, { removed: { ...before, board: "main" } }) : json(200, { ok: true }));
    const key = await queue(add("o-cult"));
    outbox.undoDeckEdit(key);
    await outbox.flushOutbox();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/decks/7/cards", "DELETE /api/decks/7/cards/9?cut=0", "POST /api/decks/7/cards/restore"]);
    expect(calls[2].body).toEqual({ removed: before });
  });

  it("undoes an add tapped while it was on its way, once the server has it", async () => {
    let answer!: (r: Response) => void;
    answers = (url, init) => (init.method === "POST" ? new Promise<Response>((r) => (answer = r)) : json(200, { removed: { id: 5 } }));
    const key = outbox.queueDeckEdit(add("o-cult"));
    const sending = outbox.flushOutbox();
    await Promise.resolve();
    expect(outbox.undoDeckEdit(key)).toBe(true);
    answer(json(201, { ok: true, rowId: 5, before: null, wasCut: false }));
    await sending;
    await outbox.flushOutbox();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/decks/7/cards", "DELETE /api/decks/7/cards/5?cut=0"]);
    expect(queued()).toEqual([]);
  });

  it("drops an add undone on its way when it didn't go through", async () => {
    let answer!: (r: Response) => void;
    answers = () => new Promise<Response>((r) => (answer = r));
    const key = outbox.queueDeckEdit(add("o-cult"));
    const sending = outbox.flushOutbox();
    await Promise.resolve();
    outbox.undoDeckEdit(key);
    answer(json(503));
    await sending;
    expect(queued()).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

/** The not-saved list, as the page reads it (useOutbox's snapshot). */
const snapshotFailed = () => outbox.useOutbox().failed;

describe("a game logged from the outbox", () => {
  it("goes with its key as the Idempotency-Key, the same key when it's tried again", async () => {
    const heads: (string | null)[] = [];
    answers = (_url, init) => {
      heads.push(new Headers(init.headers).get("Idempotency-Key"));
      return heads.length === 1 ? Promise.reject(new TypeError("offline")) : json(201, { game: { id: 1 } });
    };
    const key = await queue({ kind: "game", deckId: 7, game: { result: "win", playedAt: "2026-12-19", players: 4, turns: 6 } });
    expect(outbox.editStatus(key)).toBe("waiting");
    await outbox.flushOutbox();
    expect(outbox.editStatus(key)).toBe("sent");
    expect(heads).toEqual([key, key]);
    expect(calls.at(-1)).toMatchObject({ url: "/api/decks/7/games", method: "POST", body: { result: "win", turns: 6 } });
  });

  it("says when the server turned it down", async () => {
    answers = () => json(404, { error: "That deck isn’t there any more" });
    const key = await queue({ kind: "game", deckId: 7, game: { result: "loss", playedAt: "2026-12-19", players: 4 } });
    expect(outbox.editStatus(key)).toBe("failed");
  });
});
