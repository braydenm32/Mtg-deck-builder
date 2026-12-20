"use client";

import type { FoilVerdict } from "@/scanner/finish";
import type { ScanResult } from "@/scanner/identify";

/**
 * Scans kept on this device in IndexedDB, so they survive a reload and the app being closed:
 * - waiting: pictures that couldn't reach the app (no signal at the shop or the game store), read as
 *   soon as it's back. One the server couldn't read stays in the page's "Couldn't read" list.
 * - review: cards waiting "to check" (unsure scans, with their picture), until they're added or
 *   skipped, or the list is cleared.
 */

export type WaitingScan = { key: string; image: Blob; kind: "card" | "photo"; at: number };

/** A scan waiting to be checked: what the scanner made of it, and the picture of the card. */
export type KeptReview = { key: string; at: number; scan: ScanResult; image?: Blob; foil?: FoilVerdict; askFinish?: boolean; pile?: number };

const DB = "tutor-scans";
const WAITING = "waiting";
const REVIEW = "review";

function open(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const req = indexedDB.open(DB, 2);
    req.onupgradeneeded = () => {
      // Version 1 had only the waiting store.
      for (const name of [WAITING, REVIEW]) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(undefined);
  });
}

async function run<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve) => {
    const tx = db.transaction(store, mode);
    const req = f(tx.objectStore(store));
    tx.oncomplete = () => (db.close(), resolve(req.result));
    tx.onerror = tx.onabort = () => (db.close(), resolve(undefined));
  });
}

async function all<T extends { at: number }>(store: string): Promise<T[]> {
  const rows = ((await run(store, "readonly", (st) => st.getAll()).catch(() => undefined)) ?? []) as T[];
  return rows.sort((a, b) => a.at - b.at);
}

export const keepWaitingScan = (s: WaitingScan) => run(WAITING, "readwrite", (st) => st.put(s)).catch(() => undefined);

export const dropWaitingScan = (key: string) => run(WAITING, "readwrite", (st) => st.delete(key)).catch(() => undefined);

/** Oldest first. */
export const waitingScans = () => all<WaitingScan>(WAITING);

export const keepReview = (r: KeptReview) => run(REVIEW, "readwrite", (st) => st.put(r)).catch(() => undefined);

export const dropReview = (key: string) => run(REVIEW, "readwrite", (st) => st.delete(key)).catch(() => undefined);

/** Cards still to check, oldest first. */
export const keptReviews = () => all<KeptReview>(REVIEW);
