import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { games } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { cleanPod, listGames } from "@/lib/deck/games";
import { createDeck, deleteDeck } from "@/lib/deck/store";
import { describeEdit, editRequest, outcomeOf, rowOverlay, undoEdits, type DeckEdit } from "@/lib/offline/deck-edits";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { POST as logRoute } from "@/app/api/decks/[id]/games/route";
import { tempDb } from "./helpers";

/*
 * A game logged at the table goes through the device's deck outbox as a "game" edit: here it goes
 * through the real route, sent twice with the same key (the answer was lost), and to a deck that's gone.
 */

const LEADER = {
  object: "card",
  id: "90000000-0000-4000-8000-000000000001",
  oracle_id: "91111111-0000-4000-8000-000000000001",
  name: "Game Leader",
  lang: "en",
  released_at: "2024-01-01",
  layout: "normal",
  mana_cost: "{1}{W}",
  cmc: 2,
  type_line: "Legendary Creature — Human",
  oracle_text: "",
  colors: ["W"],
  color_identity: ["W"],
  keywords: [],
  legalities: { commander: "legal" },
  games: ["paper"],
  set: "tst",
  set_name: "Test Set",
  set_type: "expansion",
  collector_number: "1",
  rarity: "rare",
  finishes: ["nonfoil"],
  prices: { usd: "1.00" },
  image_uris: { small: "s.jpg", normal: "n.jpg" },
} as unknown as ScryfallCard;

const g = globalThis as unknown as { __mtgDb?: Promise<Db> };
let db: Db;
let cleanup: () => void;
let deckId: number;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  g.__mtgDb = Promise.resolve(db);
  await storeScryfallCards(db, [LEADER]);
  deckId = (await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Games", status: "built" })).id;
});
afterEach(() => {
  delete g.__mtgDb;
  cleanup();
});

const edit = (over: Partial<Extract<DeckEdit, { kind: "game" }>> = {}): Extract<DeckEdit, { kind: "game" }> => ({
  kind: "game",
  key: "lzz1-0-abcd",
  at: 0,
  deckId,
  game: { result: "win", playedAt: "2026-12-19", players: 4, turns: 8, notes: "Ended on 12 life.", pod: { seat: 2, opponents: ["Atraxa, Praetors' Voice", " ", "Krenko, Mob Boss"] } },
  ...over,
});

/** Send it the way the outbox does: editRequest's call, with the edit's key as the Idempotency-Key. */
async function send(e: DeckEdit) {
  const req = editRequest(e);
  const id = req.url.match(/^\/api\/decks\/(\d+)\/games$/)?.[1];
  if (!id) throw new Error(`Not the game log: ${req.url}`);
  const res = await logRoute(
    new Request(`http://localhost${req.url}`, { method: req.method, body: JSON.stringify(req.body), headers: { "Content-Type": "application/json", "Idempotency-Key": e.key } }),
    { params: Promise.resolve({ id }) },
  );
  return { res, outcome: outcomeOf(e, res.status) };
}

describe("logging a game from the outbox", () => {
  it("logs it once with the pod, even when it's sent again with the same key", async () => {
    const first = await send(edit());
    expect(first.res.status).toBe(201);
    expect(first.outcome).toBe("done");
    const again = await send(edit());
    expect(again.outcome).toBe("done");
    expect(await again.res.json()).toEqual(await first.res.clone().json());
    const list = await listGames(db, { deckId });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ result: "win", turns: 8, pod: { seat: 2, opponents: ["Atraxa, Praetors' Voice", "Krenko, Mob Boss"] } });
    // A different game (a new key) is a new row.
    await send(edit({ key: "lzz1-1-efgh" }));
    expect(await db.select().from(games)).toHaveLength(2);
  });

  it("keeps how the game ended with it, and still logs a game whose ending doesn't fit", async () => {
    const end = {
      players: [
        { name: "You", life: 12 },
        { name: "Player 2", life: 0, out: 6, why: "life" as const, commander: "Atraxa, Praetors' Voice" },
        { name: "Player 3", life: 19, out: 8, why: "commander" as const },
        { name: "Player 4", life: -3, out: 8, why: "life" as const },
      ],
      damage: [[2, 0, 21]] as [number, number, number][],
    };
    const base = edit();
    const sent = await send({ ...base, game: { ...base.game, pod: { seat: 2, end } } });
    expect(sent.res.status).toBe(201);
    expect((await listGames(db, { deckId }))[0].pod).toEqual({ seat: 2, end });
    // An ending the server can't read is left out; the game isn't turned down (the outbox would drop it).
    const odd = await send({ ...base, key: "lzz1-2-ijkl", game: { ...base.game, pod: { seat: 3, end: { players: [] } as never } } });
    expect(odd.res.status).toBe(201);
    expect((await listGames(db, { deckId }))[0].pod).toEqual({ seat: 3 });
  });

  it("drops a game for a deck that's gone instead of trying again forever", async () => {
    await deleteDeck(db, deckId);
    const { res, outcome } = await send(edit());
    expect(res.status).toBe(404);
    expect(outcome).toBe("failed");
    expect(await db.select().from(games)).toHaveLength(0);
  });

  it("turns down a game that makes no sense (400), so it isn't retried", async () => {
    const { res, outcome } = await send(edit({ game: { result: "win", playedAt: "yesterday", players: 4 } }));
    expect(res.status).toBe(400);
    expect(outcome).toBe("failed");
  });

  it("names it in the list of changes waiting, touches no cards and has nothing to undo once sent", () => {
    const e = edit();
    expect(describeEdit(e)).toBe("Logged a win on turn 8");
    expect(describeEdit(edit({ game: { result: "draw", playedAt: "2026-12-19", players: 3 } }))).toBe("Logged a draw");
    expect(rowOverlay([e], { id: 1, oracleId: LEADER.oracle_id!, board: "main" })).toEqual({ hidden: false });
    expect(undoEdits(e, { game: { id: 1 } })).toEqual([]);
  });
});

describe("cleanPod", () => {
  it("keeps a seat inside the pod and one commander per other player", () => {
    expect(cleanPod({ seat: 5, opponents: ["A", "B", "C", "D"] }, 4)).toEqual({ opponents: ["A", "B", "C"] });
    expect(cleanPod({ seat: 1, opponents: ["", "  "] }, 2)).toEqual({ seat: 1 });
    expect(cleanPod({}, 4)).toBeNull();
    expect(cleanPod(undefined, 4)).toBeNull();
  });
});
