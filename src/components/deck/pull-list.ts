import type { DeckRow } from "@/app/decks/[id]/data";

/**
 * The pull list: the copies a deck holds, by the box or binder each is in, to tick off as you take
 * them out (and, when the deck is retired, to put back). Ticks are kept on this device per deck, in
 * localStorage, so they survive a reload and work offline. Retiring a deck lets go of its copies, so
 * the list is saved on the device at that moment (savePutBack) and the put-back list can still be
 * read afterwards. No server code: the deck tabs are drawn on the device too.
 */

export type PullRow = { oracleId: string; name: string; quantity: number; place: string; proxy?: boolean; commander?: boolean; basic?: boolean };
export type PullGroup = { place: string; rows: PullRow[] };
export type PullMode = "pull" | "back";

export const NO_PLACE = "No location";
export const BASICS = "Basic lands";

type Slot = Pick<DeckRow, "oracleId" | "name" | "quantity" | "board" | "state" | "basic" | "location"> & { placedProxy?: boolean };

/** The copies the deck holds: its commanders' and the 99's, each with where it lives. */
export function pullRows(v: { commanderSlots?: readonly Slot[]; cards: readonly Slot[] }): PullRow[] {
  const slots = [...(v.commanderSlots ?? []), ...v.cards.filter((c) => c.board === "main")];
  return slots
    .filter((c) => c.state === "placed")
    .map((c) => ({
      oracleId: c.oracleId,
      name: c.name,
      quantity: c.quantity,
      place: c.basic ? BASICS : c.location || NO_PLACE,
      ...(c.placedProxy ? { proxy: true } : {}),
      ...(c.board === "commander" ? { commander: true } : {}),
      ...(c.basic ? { basic: true } : {}),
    }));
}

/** By place, A to Z, then cards with no place, then basic lands last; cards A to Z within each (the commander first). */
export function pullGroups(rows: readonly PullRow[]): PullGroup[] {
  const by = new Map<string, PullRow[]>();
  for (const r of rows) by.set(r.place, [...(by.get(r.place) ?? []), r]);
  const rank = (p: string) => (p === BASICS ? 2 : p === NO_PLACE ? 1 : 0);
  return [...by.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { numeric: true }))
    .map((place) => ({ place, rows: by.get(place)!.sort((a, b) => Number(!!b.commander) - Number(!!a.commander) || a.name.localeCompare(b.name)) }));
}

/** Cards ticked of the cards in the list (a row of 30 basic lands counts 30). */
export function pullCount(rows: readonly PullRow[], ticks: Iterable<string>): { done: number; of: number } {
  const t = new Set(ticks);
  let done = 0;
  let of = 0;
  for (const r of rows) {
    of += r.quantity;
    if (t.has(r.oracleId)) done += r.quantity;
  }
  return { done, of };
}

/** "12 of 71 pulled", "All 71 back". */
export function pullSummary(mode: PullMode, { done, of }: { done: number; of: number }): string {
  const word = mode === "pull" ? "pulled" : "back";
  return done >= of && of > 0 ? `All ${of} ${word}` : `${done} of ${of} ${word}`;
}

export function toggleTick(ticks: readonly string[], oracleId: string): string[] {
  return ticks.includes(oracleId) ? ticks.filter((t) => t !== oracleId) : [...ticks, oracleId];
}

/* ---------- kept on the device ---------- */

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const TICKS = (deckId: number, mode: PullMode) => `tutor-pull-v1:${deckId}:${mode}`;
const PUT_BACK = (deckId: number) => `tutor-putback-v1:${deckId}`;
/** Told to every list on the page when ticks or the saved put-back list change. */
export const PULL_EVENT = "tutor-pull";

function parse<T>(raw: string | null, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function set(store: Store, key: string, value: unknown | null) {
  try {
    if (value === null) store.removeItem(key);
    else store.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or storage full: the ticks last until the page closes.
  }
}

export function readTicksRaw(store: Store, deckId: number, mode: PullMode): string | null {
  try {
    return store.getItem(TICKS(deckId, mode));
  } catch {
    return null;
  }
}

export function parseTicks(raw: string | null): string[] {
  const t = parse<unknown>(raw, []);
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
}

export const readTicks = (store: Store, deckId: number, mode: PullMode) => parseTicks(readTicksRaw(store, deckId, mode));

export function writeTicks(store: Store, deckId: number, mode: PullMode, ticks: readonly string[]) {
  set(store, TICKS(deckId, mode), ticks.length ? ticks : null);
}

/** The list as it was when the deck was retired, kept so it can be put back after its copies are let go. */
export type PutBack = { savedAt: number; rows: PullRow[] };

export function readPutBackRaw(store: Store, deckId: number): string | null {
  try {
    return store.getItem(PUT_BACK(deckId));
  } catch {
    return null;
  }
}

export function parsePutBack(raw: string | null): PutBack | null {
  const p = parse<PutBack | null>(raw, null);
  return p && Array.isArray(p.rows) ? p : null;
}

export const readPutBack = (store: Store, deckId: number) => parsePutBack(readPutBackRaw(store, deckId));

/** Retiring: keep the put-back list (the box ticks so far stay), and forget the pull ticks. */
export function savePutBack(store: Store, deckId: number, rows: readonly PullRow[], now = Date.now()) {
  set(store, PUT_BACK(deckId), { savedAt: now, rows });
  writeTicks(store, deckId, "pull", []);
}

/** The deck is in use again (or the list isn't wanted): forget the put-back list and its ticks. */
export function dropPutBack(store: Store, deckId: number) {
  set(store, PUT_BACK(deckId), null);
  writeTicks(store, deckId, "back", []);
}
