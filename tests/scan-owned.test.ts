import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, deckCards } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { addWant } from "@/lib/collection/wants";
import { addPrinting, moveItem } from "@/lib/collection/service";
import { afterAdded, cueFor, cueText, isValuable, NO_CUES, type ScanCues } from "@/lib/collection/scan-cues";
import { loadScanCues } from "@/lib/collection/scan-needs";
import { lookUpScannedCard, moveScannedCopy, pickCopy, pullScannedCopy, type StackLite } from "@/lib/collection/scan-owned";
import { addDeckCard, createDeck, getDeck } from "@/lib/deck/store";
import { NotFoundError } from "@/lib/errors";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { tempDb } from "./helpers";

let n = 0;
function fake(name: string, type = "Artifact", ci = "", oracle?: string): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `72000000-0000-4000-8000-${hex}`,
    oracle_id: oracle ?? `73333333-0000-4000-8000-${hex}`,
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
    finishes: ["nonfoil", "foil"],
    prices: { usd: "1.00" },
    image_uris: { small: "s.jpg", normal: "n.jpg" },
  } as unknown as ScryfallCard;
}

const LEADER = fake("Owned Leader", "Legendary Creature — Human", "W");
const RING = fake("Ring", "Artifact");
// A second printing of Ring (same card, another set).
const RING_2 = { ...fake("Ring", "Artifact", "", RING.oracle_id), set: "tsu" } as ScryfallCard;
const ORB = fake("Orb", "Artifact");
const PLAINS = fake("Plains", "Basic Land — Plains");

let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, [LEADER, RING, RING_2, ORB, PLAINS]);
});
afterEach(() => cleanup());

const stack = (s: Partial<StackLite> & { id: number }): StackLite => ({ printingId: "p1", finish: "nonfoil", lang: "en", location: "", quantity: 1, proxy: false, ...s });

describe("which copy a scan moves", () => {
  const want = { printingId: "p1", finish: "foil", lang: "en" };
  it("takes the printing and finish scanned, not one already in the box, and a free copy before a deck's", () => {
    const stacks = [stack({ id: 1, location: "Box A", finish: "foil" }), stack({ id: 2, printingId: "p2", finish: "foil" }), stack({ id: 3, finish: "foil", location: "Binder" }), stack({ id: 4, finish: "foil", location: "Deck box" })];
    // Stack 3 is used by a deck; 4 is free.
    const r = pickCopy(stacks, new Map([[3, 1]]), want, "Box A");
    expect(r).toMatchObject({ pick: { id: 4 }, exact: true, inDeck: false, already: false });
    // Every copy of the exact printing is in decks: still that printing, said to be a deck's.
    expect(pickCopy(stacks.slice(0, 3), new Map([[3, 1]]), want, "Box A")).toMatchObject({ pick: { id: 3 }, exact: true, inDeck: true });
    // A real card before a proxy of the very printing.
    expect(pickCopy([stack({ id: 5, finish: "foil", proxy: true }), stack({ id: 6, printingId: "p9" })], new Map(), want, "Box A").pick?.id).toBe(6);
  });

  it("says when every copy is there already, and when there's none", () => {
    expect(pickCopy([stack({ id: 1, location: "Box A" })], new Map(), want, "Box A")).toEqual({ already: true, exact: false, inDeck: false });
    expect(pickCopy([], new Map(), want, "Box A")).toEqual({ already: false, exact: false, inDeck: false });
  });
});

describe("scanning cards you own", () => {
  it("moves one copy into a box, merging with the stack there, and Undo moves it back", async () => {
    const a = await addPrinting(db, { scryfallId: RING.id, quantity: 3, location: "Bulk 1" }, { source: "scanner" });
    await addPrinting(db, { scryfallId: RING.id, location: "Box A" }, { source: "scanner" });
    const r = await moveScannedCopy(db, { oracleId: RING.oracle_id!, printingId: RING.id, finish: "nonfoil", lang: "en" }, " Box A ");
    expect(r).toMatchObject({ already: false, from: { itemId: a.itemId, location: "Bulk 1" }, to: { location: "Box A" }, exact: true });
    const rows = await db.select().from(collectionItems).where(eq(collectionItems.oracleId, RING.oracle_id!));
    expect(Object.fromEntries(rows.map((x) => [x.location, x.quantity]))).toEqual({ "Bulk 1": 2, "Box A": 2 });
    // Undo: one copy from the box stack back where it came from.
    if (r.already) throw new Error("moved");
    await moveItem(db, r.to.itemId, r.from.location, 1);
    const back = await db.select().from(collectionItems).where(eq(collectionItems.oracleId, RING.oracle_id!));
    expect(Object.fromEntries(back.map((x) => [x.location, x.quantity]))).toEqual({ "Bulk 1": 3, "Box A": 1 });
  });

  it("says when the copies are all there, and refuses a card you don't own", async () => {
    await addPrinting(db, { scryfallId: RING.id, location: "Box A" }, { source: "scanner" });
    expect(await moveScannedCopy(db, { oracleId: RING.oracle_id!, printingId: RING.id, finish: "nonfoil" }, "Box A")).toEqual({ already: true, location: "Box A" });
    await expect(moveScannedCopy(db, { oracleId: ORB.oracle_id!, printingId: ORB.id, finish: "nonfoil" }, "Box A")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("pulls a copy you own into a deck, saying where it was", async () => {
    await addPrinting(db, { scryfallId: RING_2.id, location: "Binder 2" }, { source: "scanner" });
    const deck = await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Table deck", status: "building" });
    const r = await pullScannedCopy(db, deck.id, RING.oracle_id!);
    expect(r).toMatchObject({ deck: "Table deck", held: true, from: "Binder 2", status: "building" });
    expect(r!.cardId).toBeGreaterThan(0);
    const v = (await getDeck(db, deck.id))!;
    expect(v.cards.find((c) => c.name === "Ring")).toMatchObject({ board: "main", state: "placed" });
    expect(await pullScannedCopy(db, 9999, RING.oracle_id!)).toBeUndefined();
    // An idea deck lists it but holds no copy.
    const idea = await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Idea deck", status: "idea" });
    expect(await pullScannedCopy(db, idea.id, RING.oracle_id!)).toMatchObject({ held: false, from: null, status: "idea" });
  });

  it("looks a card up: copies, this printing, places and the decks holding one", async () => {
    await addPrinting(db, { scryfallId: RING.id, quantity: 2, location: "Bulk 1" }, { source: "scanner" });
    await addPrinting(db, { scryfallId: RING_2.id, location: "Box A" }, { source: "scanner" });
    const deck = await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Table deck", status: "building" });
    await addDeckCard(db, deck.id, RING.oracle_id!);
    const r = await lookUpScannedCard(db, RING.oracle_id!, RING_2.id);
    expect(r).toMatchObject({ owned: 3, free: 2, printing: 1, places: [{ location: "Bulk 1", copies: 2 }, { location: "Box A", copies: 1 }], decks: [{ name: "Table deck" }] });
    expect(await lookUpScannedCard(db, ORB.oracle_id!, ORB.id)).toMatchObject({ owned: 0, printing: 0, places: [] });
  });
});

describe("cues while scanning", () => {
  it("knows what decks are missing and what the want list asks for, from one load", async () => {
    const built = await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Built deck", status: "building" });
    const idea = await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Idea deck", status: "idea" });
    // Ring: no copy, so both lack it. Orb: one copy, free for the built deck, and owned, so the idea has it too.
    await addPrinting(db, { scryfallId: ORB.id }, { source: "scanner" });
    for (const d of [built.id, idea.id]) {
      await addDeckCard(db, d, RING.oracle_id!);
      await addDeckCard(db, d, ORB.oracle_id!);
      await addDeckCard(db, d, PLAINS.oracle_id!);
    }
    await addWant(db, RING.oracle_id!, 2);
    const cues = await loadScanCues(db);
    expect(cueFor(cues, RING.oracle_id)).toEqual({ decks: ["Built deck", "Idea deck"], wanted: true });
    expect(cueFor(cues, ORB.oracle_id)).toBeUndefined();
    expect(cueFor(cues, PLAINS.oracle_id)).toBeUndefined();
    // Scanning into the built deck: that deck isn't named.
    expect(cueFor(cues, RING.oracle_id, built.id)).toEqual({ decks: ["Idea deck"], wanted: true });
    // A copy not yet dealt to the deck is still free for it, so the deck isn't missing it.
    await db.update(deckCards).set({ collectionItemId: null }).where(eq(deckCards.oracleId, ORB.oracle_id!));
    expect(cueFor(await loadScanCues(db), ORB.oracle_id)).toBeUndefined();
    // Another building deck takes the only Orb: the first one is missing it now.
    const other = await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Other deck", status: "building" });
    await addDeckCard(db, other.id, ORB.oracle_id!);
    expect(cueFor(await loadScanCues(db), ORB.oracle_id)).toEqual({ decks: ["Built deck"], wanted: false });
  });

  it("says less once a copy is in, and words it plainly", () => {
    const cues: ScanCues = {
      decks: [
        { id: 1, name: "Korvold", claims: true },
        { id: 2, name: "Ezuri", claims: true },
        { id: 3, name: "Idea", claims: false },
      ],
      needs: { a: [0, 1, 2] },
      wants: { a: 1 },
    };
    expect(cueText(cueFor(cues, "a"))).toBe("Korvold and 2 other decks need it, and it's on your want list");
    const once = afterAdded(cues, "a");
    expect(cueFor(once, "a")).toEqual({ decks: ["Ezuri"], wanted: false });
    expect(cueText(cueFor(once, "a"))).toBe("Ezuri needs it");
    expect(cueFor(afterAdded(cues, "a", 2), "a")).toEqual({ decks: ["Korvold"], wanted: false });
    expect(cueFor(afterAdded(once, "a"), "a")).toBeUndefined();
    expect(afterAdded(cues, "b")).toBe(cues);
    expect(cueText({ decks: [], wanted: true })).toBe("On your want list");
    expect(cueText({ decks: ["A", "B"], wanted: false })).toBe("A and B need it");
    expect(cueFor(NO_CUES, undefined)).toBeUndefined();
  });

  it("calls a card valuable at the deck builder's too-expensive line", () => {
    expect(isValuable(30)).toBe(true);
    expect(isValuable(29.99)).toBe(false);
    expect(isValuable(null)).toBe(false);
  });
});
