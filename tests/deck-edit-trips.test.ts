import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, deckCards } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { addDeckCard, createDeck, getDeck, placeCopies, rebuildDeck, updateDeckCard } from "@/lib/deck/store";
import { tempDb } from "./helpers";

/*
 * On the hosted database every statement is a round trip from Australia, so a tap on a deck card
 * should cost as few as it can: a lock or a tag doesn't deal copies again, and the reads behind
 * dealing copies run together. Counted with DB_TRACE (src/db/client.ts), one "[db-trip]" per trip.
 */

process.env.EDHREC_ENABLED = "false";

let n = 0;
function fake(name: string, o: { type?: string; ci?: string } = {}): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `00000000-0000-4000-8000-${hex}`,
    oracle_id: `33333333-0000-4000-8000-${hex}`,
    name,
    lang: "en",
    released_at: "2024-01-01",
    layout: "normal",
    mana_cost: "{1}{B}",
    cmc: 2,
    type_line: o.type ?? "Creature — Test",
    oracle_text: "Draw a card.",
    colors: [...(o.ci ?? "B")],
    color_identity: [...(o.ci ?? "B")],
    keywords: [],
    legalities: { commander: "legal" },
    games: ["paper"],
    set: "tst",
    set_name: "Test Set",
    set_type: "expansion",
    collector_number: String(n),
    rarity: "rare",
    finishes: ["nonfoil"],
    edhrec_rank: 100 + n,
    prices: { usd: "1.00" },
    image_uris: { small: "s.jpg", normal: "n.jpg" },
  } as unknown as ScryfallCard;
}

const CARDS = [fake("Trip Lord", { type: "Legendary Creature — Vampire" }), ...Array.from({ length: 12 }, (_, i) => fake(`Trip Card ${i}`)), fake("Swamp", { type: "Basic Land — Swamp" })];
const card = (name: string) => CARDS.find((c) => c.name === name)!;

let db: Db;
let cleanup: () => void;
let trips: string[] = [];
beforeEach(async () => {
  process.env.DB_TRACE = "1";
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, CARDS);
  for (const c of CARDS.slice(0, 10))
    await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 1, source: "manual", addedAt: new Date().toISOString() });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("[db-trip]")) trips.push(args[0]);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DB_TRACE;
  cleanup();
});

async function count<T>(fn: () => Promise<T>): Promise<number> {
  trips = [];
  await fn();
  return trips.length;
}

async function building() {
  const deck = await createDeck(db, { commanderOracleId: card("Trip Lord").oracle_id!, status: "building" });
  await rebuildDeck(db, deck.id);
  const rows = await db.select().from(deckCards).where(and(eq(deckCards.deckId, deck.id), eq(deckCards.board, "main")));
  return { deck, row: rows.find((r) => r.oracleId === card("Trip Card 1").oracle_id)! };
}

describe("deck edits on a hosted database", () => {
  it("locks, tags and sets roles in one write, keeping every copy where it was", async () => {
    const { deck, row } = await building();
    const held = async () => (await db.select().from(deckCards).where(eq(deckCards.deckId, deck.id))).map((r) => [r.id, r.collectionItemId]);
    const before = await held();
    expect(before.filter(([, item]) => item !== null).length).toBeGreaterThan(5);
    expect(await count(() => updateDeckCard(db, deck.id, row.id, { locked: true }))).toBe(1);
    expect(await count(() => updateDeckCard(db, deck.id, row.id, { tags: ["combo"] }))).toBe(1);
    // Roles read the card to work out its main role, then write.
    expect(await count(() => updateDeckCard(db, deck.id, row.id, { roles: ["draw"] }))).toBe(2);
    expect(await held()).toEqual(before);
    const after = (await getDeck(db, deck.id))!;
    expect(after.cards.find((c) => c.id === row.id)).toMatchObject({ locked: true, tags: ["combo"], role: "draw" });
  });

  it("deals copies again after a change of count or board, with its reads run together", async () => {
    const { deck, row } = await building();
    // The write; the deck and its rows; what you own of them and other decks' claims (two reads sent
    // together); the update. It was six trips, each waiting for the last.
    expect(await count(() => updateDeckCard(db, deck.id, row.id, { board: "maybe" }))).toBeLessThanOrEqual(5);
    expect((await getDeck(db, deck.id))!.cards.find((c) => c.id === row.id)).toMatchObject({ board: "maybe" });
    expect(await count(() => updateDeckCard(db, deck.id, row.id, { board: "main" }))).toBeLessThanOrEqual(5);
    expect((await getDeck(db, deck.id))!.cards.find((c) => c.id === row.id)?.state).toBe("placed");
  });

  it("adds a card in a handful of trips and places your copy", async () => {
    const deck = await createDeck(db, { commanderOracleId: card("Trip Lord").oracle_id!, status: "building" });
    await placeCopies(db, deck.id);
    // Read the card, deck and row together; write the row and the deck's time together; deal copies
    // (four trips, two of them sent together). It was ten, one after another.
    expect(await count(() => addDeckCard(db, deck.id, card("Trip Card 2").oracle_id!))).toBeLessThanOrEqual(6);
    const added = (await getDeck(db, deck.id))!.cards.find((c) => c.oracleId === card("Trip Card 2").oracle_id);
    expect(added).toMatchObject({ board: "main", locked: true, state: "placed" });
  });

  it("deals copies again after a change of count", async () => {
    const { deck, row } = await building();
    await updateDeckCard(db, deck.id, row.id, { quantity: 1 });
    expect((await db.select().from(deckCards).where(eq(deckCards.id, row.id)))[0].collectionItemId).not.toBeNull();
  });

  it("gives a deck its commander's row the first time it deals copies", async () => {
    const deck = await createDeck(db, { commanderOracleId: card("Trip Lord").oracle_id!, status: "building" });
    await placeCopies(db, deck.id);
    const rows = await db.select().from(deckCards).where(and(eq(deckCards.deckId, deck.id), eq(deckCards.board, "commander")));
    expect(rows).toHaveLength(1);
    expect(rows[0].collectionItemId).not.toBeNull();
  });
});
