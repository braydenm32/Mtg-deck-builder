/**
 * Deck edits as data, so they can be kept on the device and sent later (src/lib/offline/outbox.ts).
 * Pure: what each edit asks the server, how it changes the rows a page shows until the page is
 * redrawn, what it says in a list, and what undoes it. See docs/speed.md, stage 3.
 */

import type { Pod } from "@/lib/deck/pod";

export type Board = "main" | "maybe";
export type Acquire = "buy" | "proxy" | null;

/** What a deck row looked like when it was edited: enough to name it, show it, and undo the edit. */
export type RowSnapshot = { oracleId: string; name: string; board: string; locked: boolean; acquire: Acquire; roles?: string[] | null; tags?: string[] };

/** roles: the card's roles in this deck (null = automatic); tags: your own labels. */
export type RowPatch = { locked?: boolean; board?: Board; acquire?: Acquire; roles?: string[] | null; tags?: string[] };

/** A removed deck_cards row as the server returned it, for putting it back. */
export type RemovedRow = { id: number; deckId: number; oracleId: string; board: string } & Record<string, unknown>;

/**
 * A game for the deck's game log (POST /api/decks/:id/games), logged at the table: it waits here when
 * there's no signal, and its key goes with it as the Idempotency-Key, so a send whose answer was lost
 * never logs it twice. `pod`: your seat, the other players' commanders and how it ended, when noted.
 */
export type GameLogBody = {
  result: "win" | "loss" | "draw";
  playedAt: string;
  players: number;
  turns?: number | null;
  notes?: string;
  pod?: Pod | null;
};

/** `tries`: how many times the server failed (5xx) on this edit; after MAX_SERVER_TRIES it's given up as not saved. */
type Base = { key: string; at: number; deckId: number; tries?: number };

/** Server errors on one edit before it stops holding up the edits behind it and is listed as not saved. */
export const MAX_SERVER_TRIES = 5;
export type DeckEdit =
  | (Base & { kind: "add"; oracleId: string; name: string; board: Board; acquire?: Acquire })
  | (Base & { kind: "patch"; rowId: number; card: RowSnapshot; patch: RowPatch })
  | (Base & { kind: "remove"; rowId: number; card: RowSnapshot; cut?: false; undoes?: string })
  | (Base & { kind: "restore"; removed: RemovedRow; name: string })
  /** One tap on a suggestion: `oracleId` goes into the deck and the row `outRowId` (`out`) comes out, as one call. */
  | (Base & { kind: "swap"; outRowId: number; out: RowSnapshot; oracleId: string; name: string })
  /** A game for the game log; it changes no cards. */
  | (Base & { kind: "game"; game: GameLogBody });

/**
 * The server's answer to an add (POST /api/decks/:id/cards): the row the card went to, that row as it
 * was before (null when the add made a new one) and whether the card had been cut.
 */
export type AddAnswer = { rowId: number; before: RemovedRow | null; wasCut: boolean };

/** The server's answer to a swap (POST /api/decks/:id/swaps): the row taken out, and the add's answer. */
export type SwapAnswer = { removed: RemovedRow; added: AddAnswer };

/** Spread-safe "omit key/at": what a caller passes to queue an edit. */
export type NewDeckEdit = DeckEdit extends infer E ? (E extends DeckEdit ? Omit<E, "key" | "at"> : never) : never;

/** The API call that carries out an edit (the same calls the page always made). */
export function editRequest(e: DeckEdit): { url: string; method: string; body?: unknown } {
  const base = `/api/decks/${e.deckId}/cards`;
  switch (e.kind) {
    case "add":
      return { url: base, method: "POST", body: { oracleId: e.oracleId, board: e.board, ...(e.acquire !== undefined ? { acquire: e.acquire } : {}) } };
    case "patch":
      return { url: `${base}/${e.rowId}`, method: "PATCH", body: e.patch };
    case "remove":
      return { url: `${base}/${e.rowId}${e.cut === false ? "?cut=0" : ""}`, method: "DELETE" };
    case "restore":
      return { url: `${base}/restore`, method: "POST", body: { removed: e.removed } };
    case "swap":
      return { url: `/api/decks/${e.deckId}/swaps`, method: "POST", body: { outId: e.outRowId, inOracleId: e.oracleId } };
    case "game":
      return { url: `/api/decks/${e.deckId}/games`, method: "POST", body: e.game };
  }
}

/**
 * What to do with an answer: done (drop it from the queue), wait (keep it and stop sending until
 * later: offline, or the server is busy), error (the server failed: wait too, but only so many
 * times, MAX_SERVER_TRIES), locked (the app is locked), or failed (it can never succeed).
 */
export type Outcome = "done" | "wait" | "error" | "locked" | "failed";
export function outcomeOf(e: DeckEdit, status: number | "network", redirected = false): Outcome {
  if (status === "network" || status === 408 || status === 429) return "wait";
  if (status >= 500) return "error";
  if (status === 401 || status === 403 || redirected) return "locked";
  if (status >= 200 && status < 300) return "done";
  // Removing a card that's already gone did what was asked.
  if (status === 404 && e.kind === "remove") return "done";
  return "failed";
}

/** A row as edits leave it: its board, lock and buy/proxy, or hidden when removed. */
export type RowOverlay = { hidden: boolean; board?: string; locked?: boolean; acquire?: Acquire; roles?: string[] | null; tags?: string[] };

/**
 * How unsent edits change the rows already on the page. A removed row, or one moved to the other
 * board, is hidden (it's listed with the edits waiting to send); a suggestion that was added is
 * hidden from the suggestions too.
 */
export function rowOverlay(edits: DeckEdit[], row: { id: number; oracleId: string; board: string }): RowOverlay {
  const out: RowOverlay = { hidden: false };
  for (const e of edits) {
    if (e.kind === "remove" && e.rowId === row.id) out.hidden = true;
    else if (e.kind === "swap" && (e.outRowId === row.id || (e.oracleId === row.oracleId && (row.board === "upgrade" || row.board === "wanted")))) out.hidden = true;
    else if (e.kind === "patch" && e.rowId === row.id) {
      if (e.patch.board !== undefined) out.board = e.patch.board;
      if (e.patch.locked !== undefined) out.locked = e.patch.locked;
      if (e.patch.acquire !== undefined) out.acquire = e.patch.acquire;
      if (e.patch.roles !== undefined) out.roles = e.patch.roles;
      if (e.patch.tags !== undefined) out.tags = e.patch.tags;
      // Setting roles or tags locks the card, as the server does.
      if (e.patch.roles !== undefined || e.patch.tags !== undefined) out.locked = true;
    } else if (e.kind === "add" && e.oracleId === row.oracleId && (row.board === "upgrade" || row.board === "wanted")) out.hidden = true;
  }
  if (out.board !== undefined && out.board !== row.board) out.hidden = true;
  return out;
}

/** "Added Sol Ring", "Moved Cultivate to the maybeboard", "Locked Arcane Signet". */
export function describeEdit(e: DeckEdit): string {
  switch (e.kind) {
    case "add":
      return e.board === "maybe" ? `Added ${e.name} to the maybeboard` : `Added ${e.name}`;
    case "remove":
      return `Removed ${e.card.name}`;
    case "restore":
      return `Put ${e.name} back`;
    case "swap":
      return `Swapped ${e.out.name} for ${e.name}`;
    case "game":
      return describeGame(e.game);
    case "patch": {
      const { board, locked, acquire, roles, tags } = e.patch;
      if (board !== undefined) return board === "maybe" ? `Moved ${e.card.name} to the maybeboard` : `Moved ${e.card.name} into the deck`;
      if (locked !== undefined) return locked ? `Locked ${e.card.name}` : `Unlocked ${e.card.name}`;
      if (acquire !== undefined) return acquire === "proxy" ? `${e.card.name}: to proxy` : `${e.card.name}: to buy`;
      if (roles !== undefined || tags !== undefined) return `Changed ${e.card.name}’s ${roles !== undefined ? (tags !== undefined ? "roles and tags" : "roles") : "tags"}`;
      return `Changed ${e.card.name}`;
    }
  }
}

/** "Logged a win on turn 7", "Logged a loss". */
export function describeGame(g: Pick<GameLogBody, "result" | "turns">): string {
  return `Logged a ${g.result}${g.turns ? ` on turn ${g.turns}` : ""}`;
}

/**
 * The edit that undoes a change or removal the server already has, or undefined when there's none: a
 * removal needs the row the server sent back. (An add can take two edits to undo: see undoEdits.)
 */
export function inverseEdit(e: DeckEdit, answer?: unknown): NewDeckEdit | undefined {
  if (e.kind === "patch") {
    const back: RowPatch = {};
    if (e.patch.board !== undefined) back.board = e.card.board === "maybe" ? "maybe" : "main";
    if (e.patch.locked !== undefined) back.locked = e.card.locked;
    if (e.patch.acquire !== undefined) back.acquire = e.card.acquire;
    if (e.patch.roles !== undefined) back.roles = e.card.roles ?? null;
    if (e.patch.tags !== undefined) back.tags = e.card.tags ?? [];
    if ((e.patch.roles !== undefined || e.patch.tags !== undefined) && !e.card.locked) back.locked = false;
    const card = { ...e.card, ...e.patch } as RowSnapshot;
    return { kind: "patch", deckId: e.deckId, rowId: e.rowId, card, patch: back };
  }
  if (e.kind === "remove") {
    const removed = (answer as { removed?: RemovedRow } | undefined)?.removed;
    return removed ? { kind: "restore", deckId: e.deckId, removed, name: e.card.name } : undefined;
  }
  return undefined;
}

/**
 * The edits that undo one the server already has (empty when there's none). An add is undone from the
 * server's answer: a new row is removed again (without cutting the card, unless it was cut before);
 * a row the add changed (a suggestion taken, a basic land counted up, a maybeboard card moved in) is
 * removed and put back as it was.
 */
export function undoEdits(e: DeckEdit, answer?: unknown): NewDeckEdit[] {
  if (e.kind === "swap") {
    // Both halves: the card that went in comes out again (as an undone add), and the old row goes back.
    const a = answer as Partial<SwapAnswer> | undefined;
    if (!a?.removed || typeof a.added?.rowId !== "number") return [];
    const add = { kind: "add", key: e.key, at: e.at, deckId: e.deckId, oracleId: e.oracleId, name: e.name, board: "main" } as DeckEdit;
    return [...undoEdits(add, a.added), { kind: "restore", deckId: e.deckId, removed: a.removed, name: e.out.name }];
  }
  if (e.kind !== "add") {
    const back = inverseEdit(e, answer);
    return back ? [back] : [];
  }
  const a = answer as Partial<AddAnswer> | undefined;
  if (typeof a?.rowId !== "number") return [];
  const card: RowSnapshot = { oracleId: e.oracleId, name: e.name, board: e.board, locked: true, acquire: e.acquire ?? null };
  const keepCut = !!a.wasCut && !a.before;
  const remove: NewDeckEdit = { kind: "remove", deckId: e.deckId, rowId: a.rowId, card, ...(keepCut ? {} : { cut: false as const }), undoes: e.key };
  return a.before ? [remove, { kind: "restore", deckId: e.deckId, removed: a.before, name: e.name }] : [remove];
}

/**
 * Add `next` to the queue, folding it into an unsent edit where one cancels or replaces another:
 * changing the same thing on a row twice keeps the last value, and a lock that's turned back
 * before it was sent disappears.
 */
export function enqueue(queue: DeckEdit[], next: DeckEdit): DeckEdit[] {
  if (next.kind !== "patch") return [...queue, next];
  const fields = Object.keys(next.patch) as (keyof RowPatch)[];
  const out: DeckEdit[] = [];
  const patch: RowPatch = { ...next.patch };
  for (const e of queue) {
    if (e.kind === "patch" && e.rowId === next.rowId && e.deckId === next.deckId) {
      const keep: RowPatch = { ...e.patch };
      for (const f of fields) delete keep[f];
      if (Object.keys(keep).length) out.push({ ...e, patch: keep });
    } else out.push(e);
  }
  // A field set back to what the row had before any unsent edit needs no call.
  for (const f of fields) if (patch[f] === original(queue, next, f)) delete patch[f];
  return Object.keys(patch).length ? [...out, { ...next, patch }] : out;
}

/** The value a row had before the unsent edits to `field` (from the oldest one's snapshot). */
function original(queue: DeckEdit[], next: Extract<DeckEdit, { kind: "patch" }>, field: keyof RowPatch) {
  const first = queue.find((e): e is Extract<DeckEdit, { kind: "patch" }> => e.kind === "patch" && e.rowId === next.rowId && e.deckId === next.deckId && field in e.patch);
  return (first ?? next).card[field];
}
