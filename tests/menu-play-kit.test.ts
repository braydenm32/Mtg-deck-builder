import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionEvents, decks, packages, priceAlerts } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { logGame, playLines, playTotal, playWords } from "@/lib/deck/games";
import { recordVersion } from "@/lib/deck/history";
import { updateDeckSchema } from "@/lib/deck/schemas";
import { kitLine, kitOf } from "@/lib/deck/status";
import { addDeckCard, copyDeck, createDeck, getDeck, updateDeck, updateDeckCard } from "@/lib/deck/store";
import { menuDetails } from "@/lib/menu-details";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { tempDb } from "./helpers";

let n = 0;
function fake(name: string, type = "Artifact", ci = ""): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `50000000-0000-4000-8000-${hex}`,
    oracle_id: `51111111-0000-4000-8000-${hex}`,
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

const LEADER = fake("Test Leader", "Legendary Creature — Human", "W");
const OTHER = fake("Other Leader", "Legendary Creature — Elf", "G");
const A = fake("Card A");

let db: Db;
let cleanup: () => void;
let deckId: number;
let otherId: number;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, [LEADER, OTHER, A]);
  deckId = (await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Test deck", status: "idea" })).id;
  otherId = (await createDeck(db, { commanderOracleId: OTHER.oracle_id!, name: "Other deck", status: "idea" })).id;
});
afterEach(() => cleanup());

const game = (playedAt: string, result: "win" | "loss" | "draw") => ({ playedAt, result, players: 4, turns: null, notes: "" });
const day = (iso: string) => `day ${iso}`;

describe("each deck's record in a line", () => {
  it("counts games and wins per deck, and keeps the last day played", async () => {
    expect((await playLines(db)).size).toBe(0);
    await logGame(db, deckId, game("2026-12-01", "win"));
    await logGame(db, deckId, game("2026-12-12", "loss"));
    await logGame(db, deckId, game("2026-12-05", "win"));
    await logGame(db, otherId, game("2026-11-20", "draw"));
    const lines = await playLines(db);
    expect(lines.get(deckId)).toEqual({ played: 3, wins: 2, lastPlayed: "2026-12-12" });
    expect(lines.get(otherId)).toEqual({ played: 1, wins: 0, lastPlayed: "2026-11-20" });
    expect(playWords(lines.get(deckId)!, day)).toBe("2 wins of 3 · played day 2026-12-12");
    expect(playWords({ played: 1, wins: 1, lastPlayed: "2026-12-01" }, day)).toBe("1 win of 1 · played day 2026-12-01");
    expect(playTotal(lines.values())).toBe("4 games · 2 wins · 50%");
  });

  it("says nothing overall until a game is logged", () => {
    expect(playTotal([])).toBeNull();
    expect(playTotal([{ played: 1, wins: 0, lastPlayed: "2026-12-01" }])).toBe("1 game · 0 wins · 0%");
  });
});

describe("what a More sheet says under each entry", () => {
  it("has nothing live to say about an empty app, so the fixed lines stay", async () => {
    expect(await menuDetails(db, "/collection")).toEqual({});
    expect(await menuDetails(db, "/decks")).toEqual({});
    expect(await menuDetails(db, `/decks/${deckId}`)).toEqual({});
    expect(await menuDetails(db, "/")).toEqual({});
    expect(await menuDetails(db, "/no/such/page")).toEqual({});
  });

  it("tells a deck's record, saved versions, look and proxies", async () => {
    await logGame(db, deckId, game("2026-12-01", "win"));
    await logGame(db, deckId, game("2026-12-02", "loss"));
    await logGame(db, otherId, game("2026-12-03", "win"));
    const { rowId } = await addDeckCard(db, deckId, A.oracle_id!);
    await updateDeckCard(db, deckId, rowId, { acquire: "proxy" });
    await recordVersion(db, deckId, "changes", { now: new Date("2026-12-10T03:00:00Z") });
    await updateDeck(db, deckId, { settings: { aesthetic: { looks: ["fullart"] } } });
    const d = await menuDetails(db, `/decks/${deckId}/cards`);
    expect(d["/decks/[id]/games"]).toBe("1 win of 2");
    expect(d["/decks/[id]/history"]).toMatch(/^1 saved version · latest 10 Dec 2026$/);
    expect(d["/decks/[id]/look"]).toBeTruthy();
    expect(d["/decks/[id]/proxies"]).toBe("1 marked to proxy");
    // Another deck's sheet says only its own.
    expect((await menuDetails(db, `/decks/${otherId}`))["/decks/[id]/games"]).toBe("1 win of 1");
    // No such deck: nothing, not an error.
    expect(await menuDetails(db, "/decks/9999/cards")).toEqual({});
  });

  it("tells the collection's alerts and last change, and the decks' packages", async () => {
    await db.insert(priceAlerts).values([
      { oracleId: A.oracle_id!, printingId: A.id, direction: "below", usd: 1, createdAt: "2026-12-01T00:00:00Z" },
      { oracleId: A.oracle_id!, printingId: A.id, direction: "above", usd: 9, createdAt: "2026-12-01T00:00:00Z", firedAt: "2026-12-02T00:00:00Z", firedUsd: 10 },
    ]);
    await db.insert(collectionEvents).values({ at: "2026-12-20T02:00:00Z", kind: "add", oracleId: A.oracle_id!, quantity: 1 });
    const c = await menuDetails(db, "/collection/wants");
    expect(c["/collection/alerts"]).toBe("2 set · 1 went off");
    expect(c["/collection/activity"]).toBe("Last change 20 Dec 2026");
    await db.insert(packages).values({ name: "Ramp", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" });
    expect((await menuDetails(db, "/decks/play"))["/decks/packages"]).toBe("1 package");
  });
});

describe("what a deck is sleeved and carried in", () => {
  it("is saved with the deck, trimmed, without counting as a change to it", async () => {
    const before = (await getDeck(db, deckId))!.deck.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    await updateDeck(db, deckId, { kit: { sleeves: "  Matte green ", box: "", playmat: "Forest" } });
    const v = (await getDeck(db, deckId))!;
    expect(kitOf(v.deck.settings)).toEqual({ sleeves: "Matte green", playmat: "Forest" });
    expect(kitLine(v.deck.settings)).toBe("Sleeves: Matte green · Playmat: Forest");
    expect(v.deck.updatedAt).toBe(before);
  });

  it("keeps the build settings, and a later settings change keeps the kit", async () => {
    await updateDeck(db, deckId, { settings: { targetBracket: 2 } });
    await updateDeck(db, deckId, { kit: { box: "Blue 100+" } });
    await updateDeck(db, deckId, { settings: { maxPrice: 5 } });
    const [d] = await db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId));
    expect(d.settings).toMatchObject({ targetBracket: 2, maxPrice: 5, kit: { box: "Blue 100+" } });
  });

  it("goes away when every entry is cleared, and a copy starts without one", async () => {
    await updateDeck(db, deckId, { kit: { sleeves: "Red" } });
    const copy = await copyDeck(db, deckId);
    expect(kitOf(copy!.settings)).toBeUndefined();
    expect(kitOf((await getDeck(db, deckId))!.deck.settings)).toEqual({ sleeves: "Red" });
    await updateDeck(db, deckId, { kit: { sleeves: " " } });
    const [d] = await db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId));
    expect(d.settings).not.toHaveProperty("kit");
    expect(kitLine(d.settings)).toBe("");
  });

  it("is checked on the way in", () => {
    expect(updateDeckSchema.safeParse({ kit: { sleeves: "x".repeat(61) } }).success).toBe(false);
    expect(updateDeckSchema.safeParse({ kit: { sleeves: "Matte green" } }).success).toBe(true);
    expect(updateDeckSchema.safeParse({ kit: { tin: "no" } }).data).toEqual({ kit: {} });
  });
});
