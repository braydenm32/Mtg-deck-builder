"use client";

import { useSyncExternalStore } from "react";
import { MAX_SERVER_TRIES } from "./deck-edits";

/**
 * Collection changes kept on this device until the server has them, the way deck edits are
 * (src/lib/offline/outbox.ts): a copy count, a move to another box, what you paid, or a card the
 * scanner added (a card typed on Add cards is sent straight away, not kept). Each is tried straight away; when the app can't be reached it waits
 * here (in localStorage, so it survives a reload) and is sent, in order, when the app is back.
 * OutboxRunner sends it alongside the deck edits and redraws the page after.
 *
 * Each write carries its key as an Idempotency-Key header, the same key every time it's sent, so a
 * write the server did but whose answer was lost isn't done twice when it's sent again
 * (src/lib/idempotency.ts). A write to a stack carries `seen`, the stack's updatedAt as the page
 * showed it; for a copy count, tags or price the server turns it down (409) when the stack has
 * changed since, on another device, and it's listed as not saved. This device's own writes don't
 * count as a change from elsewhere: when one goes through, later writes made on the same view of
 * the stack (queued, or from a page that hasn't redrawn yet) take on its new updatedAt (`advance`).
 */

const KEY = "tutor-collection-outbox-v1";
const CHANGED = "tutor-collection-outbox";

/** Why a write wasn't saved: the stack changed on another device first, the server kept failing on it, or it can't be done. */
export type NotSavedReason = "changed" | "server" | "refused";

/** One write: the same API call the page would have made, and a line saying what it is. */
export type CollectionWrite = {
  key: string;
  at: number;
  label: string;
  url: string;
  method: "POST" | "PATCH" | "DELETE";
  body?: unknown;
  /** Writes queued together (a scan and its deck add) go and are cancelled together. */
  group?: string;
  /** How many times the server failed (5xx) on it; after MAX_SERVER_TRIES it's listed as not saved. */
  tries?: number;
  /** Set once it's on the not-saved list. */
  reason?: NotSavedReason;
};
/** What a page passes: a write, and its key when it already has one (a send that was tried before). */
export type NewCollectionWrite = Omit<CollectionWrite, "key" | "at" | "tries" | "reason"> & { key?: string };

export type CollectionOutcome = "done" | "wait" | "error" | "locked" | "failed";

/**
 * What to do with an answer: as for deck edits (src/lib/offline/deck-edits.ts outcomeOf): wait on no
 * answer, try a server fault again a few times, and drop what's done or can never work. A change to
 * a stack that's already gone has had its change.
 */
export function collectionOutcome(w: Pick<CollectionWrite, "method">, status: number | "network", redirected = false): CollectionOutcome {
  if (status === "network" || status === 408 || status === 429) return "wait";
  if (status >= 500) return "error";
  if (status === 401 || status === 403 || redirected) return "locked";
  if (status >= 200 && status < 300) return "done";
  if (status === 404 && w.method !== "POST") return "done";
  return "failed";
}

/** The request for a write: its key goes with it every time. */
function requestOf(w: Pick<CollectionWrite, "method" | "body" | "key">): RequestInit {
  return {
    method: w.method,
    headers: { "Idempotency-Key": w.key, ...(w.body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: w.body === undefined ? undefined : JSON.stringify(w.body),
  };
}

/** The stack a write is to, from its URL (/api/collection/items/12, or …/12/sell). */
export function stackOf(url: string): number | undefined {
  const m = url.match(/^\/api\/collection\/items\/(\d+)(?:\/|$)/);
  return m ? Number(m[1]) : undefined;
}

/** The stacks an answer shows, with their updatedAt: the stack itself, a sale's `item`, a move's `from`. */
export function stacksIn(answer: unknown): Map<number, string> {
  const out = new Map<number, string>();
  const a = answer as { item?: unknown; from?: unknown } | null | undefined;
  for (const x of [a, a?.item, a?.from] as ({ id?: unknown; updatedAt?: unknown } | null | undefined)[]) {
    if (x && typeof x.id === "number" && typeof x.updatedAt === "string") out.set(x.id, x.updatedAt);
  }
  return out;
}

const seenOf = (w: Pick<CollectionWrite, "body">) => {
  const seen = (w.body as { seen?: unknown } | undefined)?.seen;
  return typeof seen === "string" ? seen : undefined;
};

/**
 * Per stack, the updatedAt each of this device's writes moved it on from and to, this session. A
 * write made on a view of the stack from before one of them (the page hadn't redrawn yet) is made on
 * top of it, so it's sent as seeing the newer value. Equality only: no clocks are compared.
 */
const advanced = new Map<number, Map<string, string>>();

/** The updatedAt a write should say it saw: what its page showed, moved on past this device's own writes since. */
export function currentSeen(id: number, seen: string): string {
  const steps = advanced.get(id);
  for (let i = 0; steps?.has(seen) && i < 100; i++) seen = steps.get(seen)!;
  return seen;
}

/** A write with its `seen` moved on past this device's own writes (see currentSeen). */
function withSeen<W extends Pick<CollectionWrite, "url" | "body">>(w: W): W {
  const id = stackOf(w.url);
  const seen = seenOf(w);
  if (id === undefined || seen === undefined) return w;
  const now = currentSeen(id, seen);
  return now === seen ? w : { ...w, body: { ...(w.body as object), seen: now } };
}

/**
 * A write went through: note what it moved its stack on to, and have the writes still waiting that
 * were made on the same view take that on (kept in the queue, so it holds over a reload). A move
 * whose copies joined a stack already there moved that stack on too: its answer says from what
 * (`joined`), so a tag or count queued on the joined stack isn't taken for another device's change.
 */
export function advance(w: Pick<CollectionWrite, "url" | "body">, answer: unknown, queue: CollectionWrite[] = []): CollectionWrite[] {
  const id = stackOf(w.url);
  const shown = stacksIn(answer);
  const steps: [id: number, from: string, to: string][] = [];
  const from = seenOf(w);
  const to = id === undefined ? undefined : shown.get(id);
  if (id !== undefined && from !== undefined && to !== undefined && to !== from) steps.push([id, from, to]);
  const a = answer as { id?: unknown; updatedAt?: unknown; joined?: unknown } | null | undefined;
  if (a && typeof a.id === "number" && a.id !== id && typeof a.updatedAt === "string" && (typeof a.joined === "string" || a.joined === null)) {
    const before = a.joined ?? "";
    if (before !== a.updatedAt) steps.push([a.id, before, a.updatedAt]);
  }
  for (const [stack, before, after] of steps) {
    const known = advanced.get(stack) ?? new Map<string, string>();
    known.set(before, after);
    advanced.set(stack, known);
    queue = queue.map((q) => (stackOf(q.url) === stack && seenOf(q) === before ? { ...q, body: { ...(q.body as object), seen: after } } : q));
  }
  return queue;
}

let memory: CollectionWrite[] = [];
type State = "idle" | "sending" | "waiting" | "locked";
let state: State = "idle";
let failed: CollectionWrite[] = [];
/** Answers to writes sent this session, by key (the scanner's Undo needs the stack a queued add made). */
const answers = new Map<string, unknown>();
let snapshot: { queue: CollectionWrite[]; state: State; failed: CollectionWrite[] } | undefined;

function read(): CollectionWrite[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as CollectionWrite[]) : [];
  } catch {
    return memory;
  }
}

function write(queue: CollectionWrite[]) {
  memory = queue;
  try {
    if (queue.length) window.localStorage.setItem(KEY, JSON.stringify(queue));
    else window.localStorage.removeItem(KEY);
  } catch {
    // Private mode or storage full: the queue lives in memory until the page closes.
  }
  changed();
}

function changed() {
  snapshot = undefined;
  window.dispatchEvent(new Event(CHANGED));
}

const EMPTY: { queue: CollectionWrite[]; state: State; failed: CollectionWrite[] } = { queue: [], state: "idle", failed: [] };

function subscribe(fn: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) {
      snapshot = undefined;
      fn();
    }
  };
  window.addEventListener(CHANGED, fn);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGED, fn);
    window.removeEventListener("storage", onStorage);
  };
}

export function useCollectionOutbox() {
  return useSyncExternalStore(subscribe, () => (snapshot ??= { queue: read(), state, failed }), () => EMPTY);
}

let counter = 0;
const newKey = () => `${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** A key for a write, made before it's first sent so a retry can carry the same one. */
export const newWriteKey = () => newKey();

/** Keep writes (in order) and send them as soon as the app can be reached. Returns their keys. */
export function queueCollectionWrites(writes: NewCollectionWrite[]): string[] {
  const group = writes.length > 1 ? newKey() : undefined;
  const made: CollectionWrite[] = writes.map((w) => ({ ...w, key: w.key ?? newKey(), at: Date.now(), ...(group ? { group } : {}) }));
  write([...read(), ...made]);
  void flushCollectionOutbox();
  return made.map((w) => w.key);
}

/** Drop a write that hasn't gone yet (and the rest of its group). False when it's already sent. */
export function cancelCollectionWrite(key: string): boolean {
  const queue = read();
  const w = queue.find((x) => x.key === key);
  if (!w) return false;
  write(queue.filter((x) => x.key !== key && !(w.group && x.group === w.group)));
  return true;
}

/** The server's answer to a write sent this session, if it has gone. */
export const sentAnswer = (key: string) => answers.get(key);

export const collectionQueued = () => (typeof window === "undefined" ? 0 : read().length);

/** Clear the not-saved list, or just these writes from it. */
export function dismissCollectionFailed(keys?: string[]) {
  failed = keys ? failed.filter((w) => !keys.includes(w.key)) : [];
  changed();
}

/**
 * Send a write now if the app answers, else keep it to send later (with the same key, so if the
 * server did get it, it isn't done twice). Resolves to the server's answer and its status (409:
 * the stack changed on another device), or `queued: true` when it's waiting on this device, so a
 * page can carry on either way.
 */
export async function sendOrQueue(w: NewCollectionWrite): Promise<{ queued: false; ok: boolean; status: number; answer: unknown } | { queued: true; key: string }> {
  const key = w.key ?? newKey();
  let tries: number | undefined;
  // Writes already waiting go first, so this one can't overtake them.
  if (collectionQueued() === 0) {
    try {
      const now = withSeen(w);
      const res = await fetch(w.url, requestOf({ ...now, key }));
      const outcome = collectionOutcome(w, res.status, res.redirected);
      if (outcome === "error") tries = 1;
      else if (outcome !== "wait") {
        const answer = await res.json().catch(() => undefined);
        if (outcome === "done") advance(now, answer);
        return { queued: false, ok: outcome === "done", status: res.status, answer };
      }
    } catch {
      // Offline, or the server didn't answer: keep it.
    }
  }
  queueCollectionWrites([{ ...w, key }]);
  if (tries) write(read().map((x) => (x.key === key ? { ...x, tries } : x)));
  return { queued: true, key };
}

let flushing: Promise<number> | undefined;

/** Send waiting writes in order, one tab at a time. Resolves to how many were sent. */
export function flushCollectionOutbox(): Promise<number> {
  if (typeof window === "undefined") return Promise.resolve(0);
  flushing ??= (async () => {
    try {
      const locks = (navigator as Navigator & { locks?: LockManager }).locks;
      return await (locks ? locks.request("tutor-collection-outbox", sendAll) : sendAll());
    } finally {
      flushing = undefined;
      if (state === "idle" && read().length) void flushCollectionOutbox();
    }
  })();
  return flushing;
}

async function sendAll(): Promise<number> {
  let count = 0;
  let gaveUp = 0;
  for (;;) {
    const [first] = read();
    if (!first) {
      setState("idle");
      break;
    }
    const next = withSeen(first);
    setState("sending");
    let status: number | "network" = "network";
    let redirected = false;
    let answer: unknown;
    try {
      const res = await fetch(next.url, requestOf(next));
      status = res.status;
      redirected = res.redirected;
      answer = await res.json().catch(() => undefined);
    } catch {
      // Offline, or the server didn't answer.
    }
    let outcome = collectionOutcome(next, status, redirected);
    let reason: NotSavedReason = status === 409 ? "changed" : "refused";
    if (outcome === "error") {
      // The server failed on it. Try again later, but a write it keeps failing on mustn't hold up
      // every write behind it: after a few tries it's listed as not saved.
      const tries = (next.tries ?? 0) + 1;
      if (tries < MAX_SERVER_TRIES) {
        write(read().map((e) => (e.key === next.key ? { ...e, tries } : e)));
        setState("waiting");
        break;
      }
      next.tries = tries;
      outcome = "failed";
      reason = "server";
    }
    if (outcome === "wait" || outcome === "locked") {
      setState(outcome === "locked" ? "locked" : "waiting");
      break;
    }
    // Sent (or never can be): drop it from the queue as it is now (another tab may have changed it).
    const rest = read().filter((e) => e.key !== next.key);
    if (outcome === "failed") {
      failed = [...failed, { ...next, reason }];
      gaveUp++;
      write(rest);
    } else {
      answers.set(next.key, answer);
      count++;
      write(advance(next, answer, rest));
    }
  }
  // Redraw the page: what was sent shows, and so does the stack as it is where a write was turned down.
  if (count || gaveUp) window.dispatchEvent(new CustomEvent("tutor-collection-sent", { detail: { count, failed: gaveUp } }));
  return count;
}

function setState(s: State) {
  if (state === s) return;
  state = s;
  changed();
}
