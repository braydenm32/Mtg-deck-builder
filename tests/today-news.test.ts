import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionEvents, collectionItems, decks, meta } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { addDeckCard, createDeck } from "@/lib/deck/store";
import type { ScryfallCard } from "@/lib/scryfall/client";
import {
  changeLabel,
  dismissNews,
  FORMAT,
  freshSets,
  NEW_CARDS,
  NEW_SET,
  newsToShow,
  noteFormatChanges,
  readTodayNews,
  refreshNewCards,
  refreshSetDigest,
} from "@/lib/today/news";
import { POST as dismissRoute } from "@/app/api/today/dismiss/route";
import { tempDb } from "./helpers";

/*
 * Today's news rows (src/lib/today/news.ts): worked out when something happens, kept in `meta`, read
 * by Today with its other `meta`. No network: EDHREC is off, so the Upgrades tab's scoring falls back
 * on EDHREC rank and theme fit, as it does for any card EDHREC hasn't seen.
 */

process.env.EDHREC_ENABLED = "false";

let n = 0;
function fake(name: string, o: { type?: string; ci?: string; rank?: number; set?: string; released?: string; gc?: boolean; legal?: string } = {}): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `a0000000-0000-4000-8000-${hex}`,
    oracle_id: `a1111111-0000-4000-8000-${hex}`,
    name,
    lang: "en",
    released_at: o.released ?? "2024-01-01",
    layout: "normal",
    mana_cost: "{2}",
    cmc: 2,
    type_line: o.type ?? "Artifact",
    oracle_text: "",
    colors: [...(o.ci ?? "")],
    color_identity: [...(o.ci ?? "")],
    keywords: [],
    legalities: { commander: o.legal ?? "legal" },
    games: ["paper"],
    set: o.set ?? "old",
    set_name: o.set === "nst" ? "New Set" : "Old Set",
    set_type: "expansion",
    collector_number: String(n),
    rarity: "rare",
    finishes: ["nonfoil"],
    prices: { usd: "1.00" },
    image_uris: { small: "s.jpg", normal: "n.jpg" },
    ...(o.rank ? { edhrec_rank: o.rank } : {}),
    ...(o.gc ? { game_changer: true } : {}),
  } as unknown as ScryfallCard;
}

const LEADER = fake("News Leader", { type: "Legendary Creature — Human", ci: "G" });
const WEAK = fake("Weak Trinket");
const OTHER = fake("Other Trinket", { rank: 9000 });
const STRONG = fake("Strong Trinket", { rank: 8 });
const BOMB = fake("Set Bomb", { rank: 3, set: "nst", released: "2027-01-10" });
const REPRINT = fake("Old Favourite", { rank: 2 });
// Previews: Scryfall says "not legal" until the set is out.
const PREVIEW = fake("Green Preview", { rank: 4, set: "nst", released: "2027-01-10", ci: "G", legal: "not_legal" });
const OFF = fake("Blue Preview", { rank: 1, set: "nst", released: "2027-01-10", ci: "U", legal: "not_legal" });
const GC1 = fake("Changer One", { gc: true });
const GC2 = fake("Changer Two", { gc: true });
const GC3 = fake("Changer Three", { gc: true });
const NEWGC = fake("Newly Changed", { gc: true });

const NOW = new Date("2026-12-20T10:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

const g = globalThis as unknown as { __mtgDb?: Promise<Db> };
let db: Db;
let cleanup: () => void;
let deckId: number;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  g.__mtgDb = Promise.resolve(db);
  // The reprint has a printing in the new set too, but it isn't new.
  const reprintInSet = { ...REPRINT, id: "a0000000-0000-4000-8000-ffffffffffff", set: "nst", released_at: "2027-01-10", collector_number: "99" } as ScryfallCard;
  await storeScryfallCards(db, [LEADER, WEAK, OTHER, STRONG, BOMB, PREVIEW, OFF, REPRINT, reprintInSet, GC1, GC2, GC3, NEWGC]);
  deckId = (await createDeck(db, { commanderOracleId: LEADER.oracle_id!, name: "Trinkets", status: "building" })).id;
  for (const c of [WEAK, OTHER]) await addDeckCard(db, deckId, c.oracle_id!);
});
afterEach(() => {
  delete g.__mtgDb;
  cleanup();
});

async function addCopy(c: ScryfallCard, at: string) {
  await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 1, source: "scanner", addedAt: at });
  await db.insert(collectionEvents).values({ at, kind: "add", oracleId: c.oracle_id!, quantity: 1 });
}

describe("your new cards upgrade these decks", () => {
  it("names the deck a new card improves, and what it would replace", async () => {
    await addCopy(STRONG, ago(30));
    const news = await refreshNewCards(db, "v1", NOW);
    expect(news?.decks).toEqual([{ id: deckId, name: "Trinkets", picks: [{ oracleId: STRONG.oracle_id, name: "Strong Trinket", out: "Weak Trinket" }] }]);
    expect(news?.cards).toBe(1);
    // Today reads it back with its other `meta`, and shows it.
    const read = await readTodayNews(db);
    expect(read.newCards?.basedOn).toBe("v1");
    expect(newsToShow(read, NOW.getTime()).newCards?.decks).toHaveLength(1);
  });

  it("waits while cards are still being added, and leaves idea decks out", async () => {
    await addCopy(STRONG, ago(1));
    expect(await refreshNewCards(db, "v1", NOW)).toBeUndefined();
    await db.update(decks).set({ status: "idea" }).where(eq(decks.id, deckId));
    const later = new Date(NOW.getTime() + 10 * 60_000);
    expect((await refreshNewCards(db, "v2", later))?.decks).toEqual([]);
  });

  it("does nothing more for a collection version it has already looked at", async () => {
    await addCopy(STRONG, ago(30));
    const first = await refreshNewCards(db, "v1", NOW);
    await db.delete(collectionEvents);
    expect(await refreshNewCards(db, "v1", NOW)).toEqual(first);
  });

  it("goes when dismissed, and after a week", async () => {
    await addCopy(STRONG, ago(30));
    await refreshNewCards(db, "v1", NOW);
    expect(newsToShow(await readTodayNews(db), NOW.getTime() + 8 * 86_400_000).newCards).toBeUndefined();
    const res = await dismissRoute(new Request("http://localhost/api/today/dismiss", { method: "POST", body: JSON.stringify({ key: NEW_CARDS }) }));
    expect(res.status).toBe(200);
    expect(newsToShow(await readTodayNews(db), NOW.getTime()).newCards).toBeUndefined();
    const bad = await dismissRoute(new Request("http://localhost/api/today/dismiss", { method: "POST", body: JSON.stringify({ key: "settings" }) }));
    expect(bad.status).toBe(400);
  });

  it("moves the data's version when it writes, so the Today page kept on the phone is saved again", async () => {
    await addCopy(STRONG, ago(30));
    await refreshNewCards(db, "v1", NOW);
    const [v] = await db.select().from(meta).where(eq(meta.key, "version:data"));
    await dismissNews(db, NEW_CARDS);
    const [w] = await db.select().from(meta).where(eq(meta.key, "version:data"));
    expect(v?.value).toBeTruthy();
    expect(w?.value).not.toBe(v?.value);
  });
});

describe("new-set digest", () => {
  const list = [
    { code: "nst", name: "New Set", releasedAt: "2027-01-10" },
    { code: "old", name: "Old Set", releasedAt: "2024-01-01" },
  ];

  it("keeps only sets with previews out or released in the last month", () => {
    expect(freshSets(list, NOW.getTime()).map((s) => s.code)).toEqual(["nst"]);
  });

  it("lists the set's new cards your decks would want, previews too, not its reprints, once per card data", async () => {
    await db.insert(meta).values({ key: "bulk:default_cards:updated_at", value: "2026-12-19" });
    const news = await refreshSetDigest(db, list, NOW);
    expect(news?.set?.code).toBe("nst");
    // The preview in the deck's colours counts; the off-colour one doesn't.
    expect(news?.decks).toEqual([
      {
        id: deckId,
        name: "Trinkets",
        picks: [
          // Each pick carries its picture, for Today's Coming up.
          { oracleId: BOMB.oracle_id, name: "Set Bomb", out: "Weak Trinket", image: "s.jpg" },
          { oracleId: PREVIEW.oracle_id, name: "Green Preview", out: "Other Trinket", image: "s.jpg" },
        ],
      },
    ]);
    await dismissNews(db, NEW_SET);
    // Same card data: nothing is worked out again, and dismissed stays dismissed.
    expect((await refreshSetDigest(db, list, NOW))?.dismissedAt).toBeTruthy();
    expect(newsToShow(await readTodayNews(db), NOW.getTime()).newSet).toBeUndefined();
  });
});

describe("format changes that touch you", () => {
  it("names a deck that a new Game Changer puts over its bracket's limit", async () => {
    for (const c of [GC1, GC2, GC3, NEWGC]) await addDeckCard(db, deckId, c.oracle_id!);
    const news = await noteFormatChanges(db, [{ oracleId: NEWGC.oracle_id!, name: "Newly Changed", gameChanger: true }], NOW);
    expect(news?.decks).toEqual([{ id: deckId, name: "Trinkets", cards: ["Newly Changed"], over: { count: 4, limit: 3, bracket: 3 } }]);
    expect(newsToShow(await readTodayNews(db), NOW.getTime()).format?.decks[0].over).toBeTruthy();
    expect(newsToShow(await readTodayNews(db), NOW.getTime() + 15 * 86_400_000).format).toBeUndefined();
  });

  it("says nothing when the change touches none of your cards", async () => {
    expect(await noteFormatChanges(db, [{ oracleId: BOMB.oracle_id!, name: "Set Bomb", legalCommander: "banned" }], NOW)).toBeUndefined();
    expect((await readTodayNews(db)).format).toBeUndefined();
  });

  it("names cards you own even when no deck runs them", async () => {
    await addCopy(BOMB, ago(60 * 24 * 30));
    const news = await noteFormatChanges(db, [{ oracleId: BOMB.oracle_id!, name: "Set Bomb", legalCommander: "banned" }], NOW);
    expect(news?.owned).toEqual([{ oracleId: BOMB.oracle_id, name: "Set Bomb" }]);
    expect(news?.decks).toEqual([]);
    expect(changeLabel(news!.changes[0])).toBe("now banned");
    expect(changeLabel({ oracleId: "x", name: "x", legalCommander: "legal", gameChanger: false })).toBe("no longer banned, no longer a Game Changer");
  });
});

it("keeps a dismissed format row dismissed until the next change", async () => {
  await addCopy(BOMB, ago(60));
  await noteFormatChanges(db, [{ oracleId: BOMB.oracle_id!, name: "Set Bomb", legalCommander: "banned" }], NOW);
  await dismissNews(db, FORMAT, NOW);
  expect(newsToShow(await readTodayNews(db), NOW.getTime()).format).toBeUndefined();
  await noteFormatChanges(db, [{ oracleId: BOMB.oracle_id!, name: "Set Bomb", legalCommander: "legal" }], NOW);
  expect(newsToShow(await readTodayNews(db), NOW.getTime()).format?.changes[0].legalCommander).toBe("legal");
});

it("leaves out previews once the set is out and they still aren't legal (banned on arrival)", async () => {
  await db.insert(meta).values({ key: "bulk:default_cards:updated_at", value: "2027-01-11" });
  const after = new Date("2027-01-11T10:00:00Z");
  const news = await refreshSetDigest(db, [{ code: "nst", name: "New Set", releasedAt: "2027-01-10" }], after);
  expect(news?.decks[0].picks.map((p) => p.name)).toEqual(["Set Bomb"]);
});
