import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, deckCards } from "@/db/schema";
import { syncCards } from "@/lib/cards/sync";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { lookReport } from "@/lib/aesthetic/report";
import { lookFitter, ownedArtists } from "@/lib/aesthetic/data";
import { createDeck, getDeck, rebuildDeck, updateDeck } from "@/lib/deck/store";
import { cardDataState } from "@/lib/cards/refresh";
import { tempDb } from "./helpers";

process.env.EDHREC_ENABLED = "false";

let n = 0;
/** One printing of a card; several printings share the oracle ID. */
function printing(name: string, o: { oracle: string; type?: string; text?: string; ci?: string; full?: boolean; borderless?: boolean; artist?: string; rank?: number; price?: number }): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `00000000-0000-4000-8000-${hex}`,
    oracle_id: o.oracle,
    name,
    lang: "en",
    released_at: "2024-01-01",
    layout: "normal",
    mana_cost: "{1}{B}",
    cmc: 2,
    type_line: o.type ?? "Creature — Vampire",
    oracle_text: o.text ?? "",
    colors: [...(o.ci ?? "B")],
    color_identity: [...(o.ci ?? "B")],
    keywords: [],
    legalities: { commander: "legal" },
    set: o.full ? "znr" : "m21",
    set_name: "Test",
    set_type: "expansion",
    collector_number: String(n),
    rarity: "rare",
    finishes: ["nonfoil", "foil"],
    edhrec_rank: o.rank ?? 1000,
    prices: { usd: String(o.price ?? 1) },
    image_uris: { small: `s${n}.jpg`, normal: `n${n}.jpg` },
    full_art: !!o.full,
    border_color: o.borderless ? "borderless" : "black",
    frame: "2015",
    artist: o.artist ?? "Plain Painter",
    illustration_id: `ill-${n}`,
  } as unknown as ScryfallCard;
}

const oracle = (i: number) => `22222222-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
// The commander, then vampires: each has a plain printing; some also a full-art one.
const CARDS: ScryfallCard[] = [
  printing("Vampire Queen", { oracle: oracle(1), type: "Legendary Creature — Vampire" }),
  ...Array.from({ length: 12 }, (_, i) => printing(`Vampire ${i + 2}`, { oracle: oracle(i + 2) })),
  ...Array.from({ length: 6 }, (_, i) => printing(`Vampire ${i + 2}`, { oracle: oracle(i + 2), full: true, artist: "Night Painter" })),
  printing("Swamp", { oracle: oracle(99), type: "Basic Land — Swamp", text: "({T}: Add {B}.)" }),
  printing("Swamp", { oracle: oracle(99), type: "Basic Land — Swamp", text: "({T}: Add {B}.)", full: true }),
];
const byName = (name: string, full = false) => CARDS.find((c) => c.name === name && !!c.full_art === full)!;

async function own(db: Db, c: ScryfallCard, quantity = 1, finish = "nonfoil") {
  const [row] = await db
    .insert(collectionItems)
    .values({ printingId: c.id, oracleId: c.oracle_id!, quantity, finish, source: "manual", addedAt: new Date().toISOString(), location: "Box" })
    .returning();
  return row;
}

let db: Db;
let cleanup: () => void;
let dir: string;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "looks-"));
  const file = path.join(dir, "cards.json");
  fs.writeFileSync(file, JSON.stringify(CARDS));
  await syncCards(db, { files: { oracle_cards: file, default_cards: file } });
  await own(db, byName("Vampire Queen"));
  // Plain copies of 2..7 and 10..13; full-art copies of 2..4 only.
  for (const i of [2, 3, 4, 5, 6, 7, 10, 11, 12, 13]) await own(db, byName(`Vampire ${i}`));
  for (const i of [2, 3, 4]) await own(db, byName(`Vampire ${i}`, true));
  await own(db, byName("Swamp", true), 40);
});
afterEach(() => {
  cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("decks with a look", () => {
  it("keeps every look a card's printings have on the card, and marks the data current", async () => {
    const [row] = await db.select({ looks: cards.looks }).from(cards).where(eq(cards.oracleId, oracle(2)));
    expect(row.looks).toEqual(expect.arrayContaining(["fullart", "foil", "artist:Plain Painter", "artist:Night Painter"]));
    const [plain] = await db.select({ looks: cards.looks }).from(cards).where(eq(cards.oracleId, oracle(10)));
    expect(plain.looks).not.toContain("fullart");
    expect((await cardDataState(db)).outdated).toBeUndefined();
  });

  it("fits your copies by finish and printing", async () => {
    const fit = (await lookFitter(db, { looks: ["fullart"] }))!;
    const stacks = await db.select().from(collectionItems);
    const fullArt = stacks.filter((s) => fit.stack(s.id) === 1).map((s) => s.printingId);
    expect(fullArt.sort()).toEqual([byName("Vampire 2", true).id, byName("Vampire 3", true).id, byName("Vampire 4", true).id, byName("Swamp", true).id].sort());
    expect(await lookFitter(db, { looks: [] })).toBeUndefined();
    const artists = await ownedArtists(db);
    // 11 plain cards and 40 full-art Swamps by one artist; the full-art vampires by another.
    expect(artists).toEqual([
      { name: "Plain Painter", copies: 51 },
      { name: "Night Painter", copies: 3 },
    ]);
  });

  it("holds your full-art copy, shows its picture, and says which cards could join the look", async () => {
    const deck = await createDeck(db, { commanderOracleId: oracle(1), status: "building", settings: { aesthetic: { looks: ["fullart"], strength: "strong" } } });
    await rebuildDeck(db, deck.id);
    const v = (await getDeck(db, deck.id))!;
    const v2 = v.cards.find((c) => c.name === "Vampire 2")!;
    expect(v2.state).toBe("placed");
    // The deck holds the full-art copy (not the plain one) and shows its picture.
    expect(v2.placedNumber).toBe(byName("Vampire 2", true).collector_number);
    expect(v2.imageNormal).toBe(byName("Vampire 2", true).image_uris!.normal);
    expect(v2.reason).toContain("Full art");
    // Basics: your full-art Swamps.
    const swamp = v.cards.find((c) => c.name === "Swamp")!;
    expect(swamp.printingId).toBe(byName("Swamp", true).id);

    const r = await lookReport(db, v);
    const status = (name: string) => r.cards.find((c) => c.name === name)?.status;
    expect(status("Vampire 2")).toBe("in");
    expect(status("Vampire 5")).toBe("get"); // you own it plain; a full-art printing exists
    expect(status("Vampire 10")).toBe("out");
    expect(r.counts.in).toBe(3);
    expect(r.owned.find((o) => o.id === "fullart")?.copies).toBe(43); // 3 vampires and 40 Swamps
    expect(r.basics).toBeGreaterThan(0);
  });

  it("only: leaves out cards whose copies aren't in the look, and suggests printings to buy", async () => {
    const deck = await createDeck(db, { commanderOracleId: oracle(1), status: "building", settings: { aesthetic: { looks: ["fullart"], strength: "only" } } });
    await rebuildDeck(db, deck.id);
    const v = (await getDeck(db, deck.id))!;
    const main = v.cards.filter((c) => c.board === "main" && !c.basic);
    const owned = main.filter((c) => c.state === "placed").map((c) => c.name).sort();
    expect(owned).toEqual(["Vampire 2", "Vampire 3", "Vampire 4"]);
    // Unowned full-art cards may be suggested to buy, and show the full-art printing.
    for (const c of main.filter((x) => x.state === "not-owned")) {
      const full = CARDS.find((p) => p.oracle_id === c.oracleId && p.full_art);
      expect(full).toBeDefined();
      expect(c.printingId).toBe(full!.id);
    }
  });

  it("re-places copies when the look changes, and an idea deck counts your best free copy", async () => {
    const deck = await createDeck(db, { commanderOracleId: oracle(1), status: "building" });
    await rebuildDeck(db, deck.id);
    const plainHeld = (await getDeck(db, deck.id))!.cards.find((c) => c.name === "Vampire 3")!;
    expect(plainHeld.placedNumber).toBe(byName("Vampire 3").collector_number);
    await updateDeck(db, deck.id, { settings: { aesthetic: { looks: ["fullart"] } } });
    const after = (await getDeck(db, deck.id))!.cards.find((c) => c.name === "Vampire 3")!;
    expect(after.placedNumber).toBe(byName("Vampire 3", true).collector_number);

    const idea = await createDeck(db, { commanderOracleId: oracle(1), status: "idea", settings: { aesthetic: { looks: ["fullart"] } } });
    await db.insert(deckCards).values({ deckId: idea.id, oracleId: oracle(4), board: "main", reason: "" });
    const r = await lookReport(db, (await getDeck(db, idea.id))!);
    // The building deck holds the full-art Vampire 4: the idea owns one but it's in that deck.
    expect(r.cards.find((c) => c.name === "Vampire 4")?.status).toBe("swap");
  });
});
