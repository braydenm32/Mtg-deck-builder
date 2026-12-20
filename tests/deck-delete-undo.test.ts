import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, deckSnapshots, decks, games, meta, printings } from "@/db/schema";
import { recordVersion } from "@/lib/deck/history";
import { deleteDeck, UNDO_DELETE_MS, undoDeleteDeck } from "@/lib/deck/store";
import { seededDb } from "./helpers";

let t: Awaited<ReturnType<typeof seededDb>>;
let db: Db;
beforeEach(async () => {
  t = await seededDb();
  db = t.db;
});
afterEach(() => t.cleanup());

const at = "2026-11-01T00:00:00.000Z";

async function deckWithEverything() {
  const [p, q] = await db.select().from(printings).limit(2);
  const [a, b] = await db
    .insert(collectionItems)
    .values([
      { printingId: p.id, oracleId: p.oracleId, quantity: 1, source: "manual", addedAt: at, location: "Box 1" },
      { printingId: q.id, oracleId: q.oracleId, quantity: 1, source: "manual", addedAt: at },
    ])
    .returning();
  const [deck] = await db
    .insert(decks)
    .values({ name: "Gone deck", commanderOracleId: p.oracleId, status: "building", folder: "Pod", shareToken: "tok", settings: { suggestUnowned: true }, createdAt: at, updatedAt: at })
    .returning();
  await db.insert(deckCards).values([
    { deckId: deck.id, oracleId: p.oracleId, board: "commander", collectionItemId: a.id, locked: true, addedBy: "user" },
    { deckId: deck.id, oracleId: q.oracleId, board: "main", collectionItemId: b.id, tags: ["Wincon"] },
  ]);
  await recordVersion(db, deck.id, "changes");
  await db.insert(games).values({ deckId: deck.id, playedAt: "2026-11-04", result: "win", createdAt: at });
  return { deck, a, b, p, q };
}

const everything = async (deckId: number) => ({
  deck: await db.select().from(decks).where(eq(decks.id, deckId)),
  cards: await db.select().from(deckCards).where(eq(deckCards.deckId, deckId)).orderBy(deckCards.id),
  versions: await db.select().from(deckSnapshots).where(eq(deckSnapshots.deckId, deckId)),
  games: await db.select().from(games).where(eq(games.deckId, deckId)),
});

describe("deleting a deck, then Undo", () => {
  it("brings back the deck, its cards and the copies they held, its history and its games, exactly", async () => {
    const { deck } = await deckWithEverything();
    const before = await everything(deck.id);
    await deleteDeck(db, deck.id, { keepForUndo: true });
    expect((await everything(deck.id)).deck).toEqual([]);
    expect(await undoDeleteDeck(db, deck.id)).toBe(true);
    expect(await everything(deck.id)).toEqual(before);
    // The kept copy is gone once used: a second Undo does nothing.
    expect(await db.select().from(meta).where(eq(meta.key, "deck:deleted"))).toEqual([]);
    expect(await undoDeleteDeck(db, deck.id)).toBe(false);
  });

  it("leaves a copy where it went in the meantime", async () => {
    const { deck, b, q } = await deckWithEverything();
    await deleteDeck(db, deck.id, { keepForUndo: true });
    const [other] = await db.insert(decks).values({ name: "Other", commanderOracleId: q.oracleId, status: "built", createdAt: at, updatedAt: at }).returning();
    await db.insert(deckCards).values({ deckId: other.id, oracleId: q.oracleId, board: "main", collectionItemId: b.id });
    expect(await undoDeleteDeck(db, deck.id)).toBe(true);
    const cards = await db.select().from(deckCards).where(eq(deckCards.deckId, deck.id));
    expect(cards.find((c) => c.oracleId === q.oracleId)?.collectionItemId).toBeNull();
    expect(cards.find((c) => c.board === "commander")?.collectionItemId).not.toBeNull();
  });

  it("keeps only the last deleted deck, and only for a while", async () => {
    const { deck } = await deckWithEverything();
    const [second] = await db.insert(decks).values({ name: "Second", commanderOracleId: deck.commanderOracleId, status: "idea", createdAt: at, updatedAt: at }).returning();
    const then = new Date();
    await deleteDeck(db, deck.id, { keepForUndo: true, now: then });
    await deleteDeck(db, second.id, { keepForUndo: true, now: then });
    expect(await db.select().from(meta).where(eq(meta.key, "deck:deleted"))).toHaveLength(1);
    expect(await undoDeleteDeck(db, deck.id)).toBe(false);
    expect(await undoDeleteDeck(db, second.id, new Date(then.getTime() + UNDO_DELETE_MS + 1))).toBe(false);
    expect(await undoDeleteDeck(db, second.id, new Date(then.getTime() + 60_000))).toBe(true);
  });

  it("keeps nothing when not asked to (a deck the builder couldn't finish making)", async () => {
    const { deck } = await deckWithEverything();
    await deleteDeck(db, deck.id);
    expect(await undoDeleteDeck(db, deck.id)).toBe(false);
  });
});
