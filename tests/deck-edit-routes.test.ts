import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { decks } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { addDeckCard, createDeck, cutOf, deleteDeck, getDeck } from "@/lib/deck/store";
import { editRequest, outcomeOf, undoEdits, type DeckEdit, type NewDeckEdit, type RemovedRow } from "@/lib/offline/deck-edits";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { POST as addCard } from "@/app/api/decks/[id]/cards/route";
import { DELETE as removeCard, PATCH as patchCard } from "@/app/api/decks/[id]/cards/[cardId]/route";
import { POST as restoreCard } from "@/app/api/decks/[id]/cards/restore/route";
import { POST as rebuild } from "@/app/api/decks/[id]/rebuild/route";
import { POST as newDeck } from "@/app/api/decks/route";
import { tempDb } from "./helpers";

/*
 * The device's outbox sends deck edits as editRequest() bodies (src/lib/offline/deck-edits.ts).
 * Here each kind goes through the real route handlers and their checks, against a real database,
 * and the answer has to mean to the outbox what it should: done, given up, or try again later.
 */

process.env.EDHREC_ENABLED = "false";

let n = 0;
function fake(name: string, type = "Artifact", ci = ""): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `70000000-0000-4000-8000-${hex}`,
    oracle_id: `71111111-0000-4000-8000-${hex}`,
    name,
    lang: "en",
    released_at: "2024-01-01",
    layout: "normal",
    mana_cost: "{1}",
    cmc: 1,
    type_line: type,
    oracle_text: "",
    colors: [...ci],
    color_identity: [...ci],
    keywords: [],
    legalities: { commander: "legal" },
    games: ["paper"],
    set: "tst",
    set_name: "Test Set",
    set_type: "expansion",
    collector_number: String(n),
    rarity: "rare",
    finishes: ["nonfoil"],
    prices: { usd: "1.00" },
    image_uris: { small: "s.jpg", normal: "n.jpg" },
  } as unknown as ScryfallCard;
}

const LEADER = fake("Route Leader", "Legendary Creature — Human", "W");
const A = fake("Route Card A");
const B = fake("Route Card B");
const C = fake("Route Card C");

const g = globalThis as unknown as { __mtgDb?: Promise<Db> };
let db: Db;
let cleanup: () => void;
let deckId: number;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  g.__mtgDb = Promise.resolve(db);
  await storeScryfallCards(db, [LEADER, A, B, C]);
  deckId = (await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Routes", status: "building" })).id;
  await addDeckCard(db, deckId, A.oracle_id!);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete g.__mtgDb;
  cleanup();
});

/** Send an edit the way the outbox does, to the route handler its URL names. */
async function send(e: NewDeckEdit) {
  const edit = { ...e, key: `k${n++}`, at: 0 } as DeckEdit;
  const req = editRequest(edit);
  const m = req.url.match(/^\/api\/decks\/(\d+)\/cards(?:\/(\w+))?(?:\?.*)?$/);
  if (!m) throw new Error(`No route for ${req.url}`);
  const [, id, rest] = m;
  const request = new Request(`http://localhost${req.url}`, {
    method: req.method,
    ...(req.body !== undefined ? { body: JSON.stringify(req.body), headers: { "Content-Type": "application/json" } } : {}),
  });
  let res: Response;
  if (!rest) res = await addCard(request, { params: Promise.resolve({ id }) });
  else if (rest === "restore") res = await restoreCard(request, { params: Promise.resolve({ id }) });
  else if (req.method === "PATCH") res = await patchCard(request, { params: Promise.resolve({ id, cardId: rest }) });
  else res = await removeCard(request, { params: Promise.resolve({ id, cardId: rest }) });
  return { status: res.status, outcome: outcomeOf(edit, res.status), body: await res.json().catch(() => undefined) };
}

const rowOf = async (name: string) => (await getDeck(db, deckId))!.cards.find((c) => c.name === name)!;
const snap = (r: { oracleId: string; name: string; board: string; locked: boolean; acquire: string | null }) => ({ oracleId: r.oracleId, name: r.name, board: r.board, locked: r.locked, acquire: r.acquire as "buy" | "proxy" | null });

describe("deck edits from the device, through the real routes", () => {
  it("carries out every kind of edit the outbox sends", async () => {
    expect(await send({ kind: "add", deckId, oracleId: B.oracle_id!, name: B.name, board: "main" })).toMatchObject({ status: 201, outcome: "done" });
    expect(await send({ kind: "add", deckId, oracleId: C.oracle_id!, name: C.name, board: "maybe", acquire: "proxy" })).toMatchObject({ status: 201, outcome: "done" });

    const a = await rowOf(A.name);
    for (const patch of [{ locked: false }, { board: "maybe" as const }, { board: "main" as const }, { acquire: "buy" as const }, { roles: ["ramp"] }, { roles: null }, { tags: ["Wincon"] }]) {
      expect(await send({ kind: "patch", deckId, rowId: a.id, card: snap(a), patch })).toMatchObject({ status: 200, outcome: "done" });
    }
    expect((await rowOf(A.name)).tags).toEqual(["Wincon"]);

    const removed = await send({ kind: "remove", deckId, rowId: a.id, card: snap(a) });
    expect(removed).toMatchObject({ status: 200, outcome: "done" });
    expect(await rowOf(A.name)).toBeUndefined();
    const back = await send({ kind: "restore", deckId, removed: (removed.body as { removed: RemovedRow }).removed, name: A.name });
    expect(back).toMatchObject({ status: 200, outcome: "done" });
    expect((await rowOf(A.name)).id).toBe(a.id);
  });

  it("undoes an add once it's sent, from the add's answer, leaving the deck as it was", async () => {
    const before = await getDeck(db, deckId);
    const look = (v: typeof before) => ({ rows: v!.cards.map((c) => [c.id, c.name, c.board, c.quantity, c.locked]).sort(), cut: cutOf(v!.deck.settings) });
    // A new card.
    const e = { kind: "add" as const, deckId, oracleId: B.oracle_id!, name: B.name, board: "main" as const };
    const added = await send(e);
    expect(added.body).toMatchObject({ ok: true, rowId: expect.any(Number), before: null, wasCut: false });
    for (const u of undoEdits({ ...e, key: "a1", at: 0 }, added.body)) expect((await send(u)).outcome).toBe("done");
    expect(look(await getDeck(db, deckId))).toEqual(look(before));

    // A maybeboard card moved into the deck goes back to the maybeboard, unlocked as it was.
    const maybe = await addDeckCard(db, deckId, C.oracle_id!, { board: "maybe" });
    await send({ kind: "patch", deckId, rowId: maybe.rowId, card: snap(await rowOf(C.name)), patch: { locked: false } });
    const was = await getDeck(db, deckId);
    const e2 = { kind: "add" as const, deckId, oracleId: C.oracle_id!, name: C.name, board: "main" as const };
    const moved = await send(e2);
    expect(moved.body).toMatchObject({ rowId: maybe.rowId, before: { id: maybe.rowId, board: "maybe", locked: false } });
    expect((await rowOf(C.name)).board).toBe("main");
    for (const u of undoEdits({ ...e2, key: "a2", at: 0 }, moved.body)) expect((await send(u)).outcome).toBe("done");
    expect(look(await getDeck(db, deckId))).toEqual(look(was));
  });

  it("answers 404 only when the deck or card isn't there, and 400 for a request that can't work", async () => {
    // A card it doesn't know, or a deck that's gone: given up and listed as not saved.
    expect(await send({ kind: "add", deckId, oracleId: "no-such-card", name: "?", board: "main" })).toMatchObject({ status: 404, outcome: "failed" });
    expect(await send({ kind: "add", deckId: 9999, oracleId: B.oracle_id!, name: B.name, board: "main" })).toMatchObject({ status: 404, outcome: "failed" });
    // Removing a row that's already gone did what was asked.
    const a = await rowOf(A.name);
    expect(await send({ kind: "remove", deckId, rowId: 99999, card: snap(a) })).toMatchObject({ status: 404, outcome: "done" });
    // Putting a row back into a deck that was deleted.
    const removed = (await send({ kind: "remove", deckId, rowId: a.id, card: snap(a) })).body as { removed: RemovedRow };
    await deleteDeck(db, deckId);
    expect(await send({ kind: "restore", deckId, removed: removed.removed, name: A.name })).toMatchObject({ status: 404, outcome: "failed" });
    // A body the route's checks refuse.
    expect(await send({ kind: "patch", deckId, rowId: a.id, card: snap(a), patch: { tags: ["x".repeat(40)] } })).toMatchObject({ status: 400, outcome: "failed" });
  });

  it("answers 500 for a fault on the server, so the outbox tries again rather than dropping the edit", async () => {
    vi.spyOn(db, "batch").mockRejectedValue(new Error("SQLITE_BUSY: database is locked"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await send({ kind: "add", deckId, oracleId: B.oracle_id!, name: B.name, board: "main" });
    expect(res).toMatchObject({ status: 500, outcome: "error" });
    expect(JSON.stringify(res.body)).not.toContain("SQLITE");
  });
});

describe("rebuild and new deck routes", () => {
  const post = (url: string, body: unknown) => new Request(`http://localhost${url}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

  it("rebuilds, and answers 404 for a deck that isn't there", async () => {
    expect((await rebuild(post(`/api/decks/${deckId}/rebuild`, {}), { params: Promise.resolve({ id: String(deckId) }) })).status).toBe(200);
    expect((await rebuild(post("/api/decks/9999/rebuild", {}), { params: Promise.resolve({ id: "9999" }) })).status).toBe(404);
  });

  it("leaves no half-made deck behind when the first build fails", async () => {
    const before = await db.select({ id: decks.id }).from(decks);
    vi.spyOn(db, "batch").mockRejectedValue(new Error("Turso timed out"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await newDeck(post("/api/decks", { commanderOracleId: LEADER.oracle_id }));
    expect(res.status).toBe(500);
    vi.restoreAllMocks();
    expect(await db.select({ id: decks.id }).from(decks)).toEqual(before);

    // An unknown commander is a 404, and makes no deck either.
    expect((await newDeck(post("/api/decks", { commanderOracleId: "no-such-card" }))).status).toBe(404);
    expect(await db.select({ id: decks.id }).from(decks)).toEqual(before);
    // And with nothing failing, the deck is made and built.
    const ok = await newDeck(post("/api/decks", { commanderOracleId: LEADER.oracle_id }));
    expect(ok.status).toBe(201);
    const { id } = (await ok.json()) as { id: number };
    expect((await getDeck(db, id))!.progress.total).toBe(100);
  });
});
