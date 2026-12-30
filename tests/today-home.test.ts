import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionEvents, collectionItems, edhrecCache, meta, valueHistory } from "@/db/schema";
import { largePicture } from "@/components/deck/slots";
import { storeScryfallCards } from "@/lib/cards/store";
import { keptReady } from "@/lib/deck/ready";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { getSettings, saveSettings } from "@/lib/settings";
import { comingUp, homeShows, lately, pickOfDay, readWeek, refreshWeek, resumeDeck, resumeStep, risingOfWeek, topOfWeek, weekDue, WEEK, type ResumeDeck } from "@/lib/today/home";
import type { NewSetNews } from "@/lib/today/news";
import { chooseView, savedView } from "@/lib/view-pref";
import { tempDb } from "./helpers";

/*
 * Today as a home screen (src/lib/today/home.ts) and the remembered views (src/lib/view-pref.ts).
 * No network: EDHREC's two "past week" pages come from a stand-in fetch.
 */

let n = 0;
function fake(name: string, type = "Artifact"): ScryfallCard {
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
    colors: [],
    color_identity: [],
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
    image_uris: { small: `${name}-s.jpg`, normal: `${name}-n.jpg` },
  } as unknown as ScryfallCard;
}

const DOOM = fake("Week Leader", "Legendary Creature — Human");
const SPOCK = fake("Second Leader", "Legendary Creature — Elf");
const TALISMAN = fake("Rising Talisman");
const SIGNET = fake("Steady Signet");
const WHIRL = fake("Whirl of Thought");

const NOW = new Date("2026-12-30T02:00:00Z");
const DAY = 86_400_000;

let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, [DOOM, SPOCK, TALISMAN, SIGNET, WHIRL]);
});
afterEach(() => cleanup());

const deck = (o: Partial<ResumeDeck> & { id: number }): ResumeDeck => ({
  name: `Deck ${o.id}`,
  status: "building",
  updatedAt: "2026-12-01T00:00:00.000Z",
  commanders: [{}],
  progress: { placed: 60, of: 100, total: 100 },
  toAcquire: 0,
  ...o,
});
const day = (iso: string) => iso;

describe("which sections Today shows", () => {
  it("shows every section until it's switched off, one at a time", async () => {
    expect(homeShows(undefined, "week")).toBe(true);
    expect(homeShows({ week: false }, "week")).toBe(false);
    expect(homeShows({ week: false }, "lately")).toBe(true);
    await saveSettings(db, { today: { week: false } });
    await saveSettings(db, { today: { lately: false } });
    await saveSettings(db, { hidePrices: true });
    // Switching one off keeps the others as they were, and so does another setting.
    expect((await getSettings(db)).today).toEqual({ week: false, lately: false });
    await saveSettings(db, { today: { week: true } });
    expect((await getSettings(db)).today).toEqual({ week: true, lately: false });
  });
});

describe("pick up where you left off", () => {
  it("takes the deck you changed or played last, never a retired one", () => {
    const decks = [deck({ id: 1, updatedAt: "2026-12-20T00:00:00.000Z" }), deck({ id: 2, updatedAt: "2026-12-10T00:00:00.000Z" }), deck({ id: 3, updatedAt: "2026-12-29T00:00:00.000Z", status: "retired" })];
    expect(resumeDeck(decks, new Map())?.id).toBe(1);
    // A game since then counts as touching the deck.
    expect(resumeDeck(decks, new Map([[2, { played: 1, wins: 1, lastPlayed: "2026-12-27" }]]))?.id).toBe(2);
    expect(resumeDeck([decks[2]], new Map())).toBeUndefined();
  });

  it("says where the deck stands and gives the one place to go next", () => {
    expect(resumeStep(deck({ id: 1, progress: { placed: 0, of: 100, total: 1 } }), undefined, day)).toEqual({ line: "Nothing picked yet", label: "Build it", href: "/decks/1" });
    expect(resumeStep(deck({ id: 1, status: "idea", progress: { placed: 71, of: 100, total: 100 } }), undefined, day)).toEqual({ line: "An idea so far · 71 of 100 in hand", label: "Open", href: "/decks/1" });
    expect(resumeStep(deck({ id: 1, toAcquire: 1 }), undefined, day)).toEqual({ line: "1 card to get", label: "See list", href: "/decks/1/missing" });
    expect(resumeStep(deck({ id: 1 }), undefined, day)).toEqual({ line: "40 cards still to place", label: "See them", href: "/decks/1/missing" });
    expect(resumeStep(deck({ id: 1, progress: { placed: 100, of: 100, total: 100 } }), undefined, day)).toEqual({ line: "Every card is in hand", label: "Playtest", href: "/decks/1/playtest" });
    const built = deck({ id: 1, status: "built", progress: { placed: 100, of: 100, total: 100 } });
    expect(resumeStep(built, undefined, day)).toEqual({ line: "Built and not played yet", label: "Play", href: "/decks/1/play" });
    expect(resumeStep(built, { played: 3, wins: 2, lastPlayed: "2026-12-27" }, day).line).toBe("2 wins of 3 · played 2026-12-27");
  });
});

describe("from your boxes", () => {
  it("picks the same one all day and the next one tomorrow", () => {
    const list = ["a", "b", "c"];
    const first = pickOfDay(list, "2026-12-30");
    expect(pickOfDay(list, "2026-12-30")).toBe(first);
    const next = pickOfDay(list, "2026-12-31");
    expect(next).not.toBe(first);
    expect(list.indexOf(next!)).toBe((list.indexOf(first!) + 1) % 3);
    expect(pickOfDay([], "2026-12-30")).toBeUndefined();
    expect(pickOfDay(["only"], "not a date")).toBe("only");
  });

  it("reads the kept ranking without working anything out, and says when it's due", async () => {
    // Nothing kept yet: nothing to show, and due.
    expect(await keptReady(db, NOW.getTime())).toEqual({ list: [], due: true });
    const keep = (o: Record<string, unknown>) => {
      const value = JSON.stringify({ format: 1, missing: [], waiting: 0, list: [{ oracleId: DOOM.oracle_id, name: "Week Leader", free: 40, top: 100 }], ...o });
      return db.insert(meta).values({ key: "ready:list", value }).onConflictDoUpdate({ target: meta.key, set: { value } });
    };
    for (const [key, value] of [["version:collection", "c2"], ["version:data", "d1"]]) await db.insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
    // Up to date: shown, not due.
    await keep({ version: "c2|d1", at: new Date(NOW.getTime() - 3 * DAY).toISOString() });
    expect(await keptReady(db, NOW.getTime())).toMatchObject({ list: [{ name: "Week Leader" }], due: false });
    // Your cards changed an hour after it was worked out: still shown, and not worked out again yet.
    await keep({ version: "c1|d1", at: new Date(NOW.getTime() - 3_600_000).toISOString() });
    expect(await keptReady(db, NOW.getTime())).toMatchObject({ list: [{ name: "Week Leader" }], due: false });
    // Changed and a day old: shown as it was, and due.
    await keep({ version: "c1|d1", at: new Date(NOW.getTime() - 2 * DAY).toISOString() });
    expect(await keptReady(db, NOW.getTime())).toMatchObject({ list: [{ name: "Week Leader" }], due: true });
  });
});

/** An EDHREC "past week" page with only what the app reads. */
const weekPage = (views: { id?: string; name: string; num_decks?: number; trend_zscore?: number }[]) => JSON.stringify({ container: { json_dict: { cardlists: [{ tag: "pastweek", cardviews: views }] } } });

describe("this week in Commander", () => {
  const COMMANDERS = weekPage([
    { id: DOOM.id, name: "Week Leader", num_decks: 2554 },
    // No printing id we know: found by its name.
    { id: "ffffffff-0000-4000-8000-000000000000", name: "Second Leader", num_decks: 649 },
    { name: "Not In The Card Data", num_decks: 5 },
  ]);
  const CARDS = weekPage([
    { id: SIGNET.id, name: "Steady Signet", num_decks: 245_631, trend_zscore: -1.9 },
    { id: TALISMAN.id, name: "Rising Talisman", num_decks: 27_509, trend_zscore: 24 },
    { id: WHIRL.id, name: "Whirl of Thought", num_decks: 5225, trend_zscore: 15.3 },
  ]);
  let asked: string[];
  const fetchImpl = async (url: string) => {
    asked.push(url);
    return new Response(url.includes("commanders/week") ? COMMANDERS : CARDS, { status: 200 });
  };
  beforeEach(() => {
    asked = [];
    process.env.EDHREC_ENABLED = "true";
  });

  it("ranks commanders as EDHREC does and cards by how fast they're rising", () => {
    const views = [
      { name: "A", trend_zscore: -2 },
      { name: "B", trend_zscore: 5 },
      { name: "C", trend_zscore: 9 },
    ];
    expect(topOfWeek(views, 2).map((v) => v.name)).toEqual(["A", "B"]);
    expect(risingOfWeek(views, 2).map((v) => v.name)).toEqual(["C", "B"]);
    // A page with no trend numbers keeps its own order.
    expect(risingOfWeek([{ name: "A" }, { name: "B" }], 2).map((v) => v.name)).toEqual(["A", "B"]);
  });

  it("is due when nothing is kept, after a day, and when your cards change", () => {
    const week = { at: NOW.toISOString(), basedOn: "c1", commanders: [], cards: [] };
    expect(weekDue(undefined, "c1", NOW.getTime())).toBe(true);
    expect(weekDue(week, "c1", NOW.getTime() + 3_600_000)).toBe(false);
    expect(weekDue(week, "c2", NOW.getTime() + 3_600_000)).toBe(true);
    expect(weekDue(week, "c1", NOW.getTime() + DAY)).toBe(true);
  });

  it("keeps the two lists with pictures and marks the cards you own, asking EDHREC once a day", async () => {
    await db.insert(collectionItems).values({ printingId: TALISMAN.id, oracleId: TALISMAN.oracle_id!, quantity: 1, source: "scanner", addedAt: NOW.toISOString() });
    const week = await refreshWeek(db, "c1", { now: NOW, fetchImpl });
    expect(asked).toEqual(["https://json.edhrec.com/pages/commanders/week.json", "https://json.edhrec.com/pages/top/week.json"]);
    expect(week?.commanders).toEqual([
      { oracleId: DOOM.oracle_id, name: "Week Leader", image: "Week Leader-s.jpg", decks: 2554, owned: false },
      { oracleId: SPOCK.oracle_id, name: "Second Leader", image: "Second Leader-s.jpg", decks: 649, owned: false },
    ]);
    // Rising first; the one going down is left out; the one you own is marked.
    expect(week?.cards.map((c) => [c.name, c.owned])).toEqual([
      ["Rising Talisman", true],
      ["Whirl of Thought", false],
    ]);
    expect(await readWeek(db)).toEqual(week);

    // An hour later, with new cards in: the marks are worked out again, EDHREC isn't asked again.
    await db.insert(collectionItems).values({ printingId: DOOM.id, oracleId: DOOM.oracle_id!, quantity: 1, source: "scanner", addedAt: NOW.toISOString() });
    // A proxy isn't a card you own.
    await db.insert(collectionItems).values({ printingId: WHIRL.id, oracleId: WHIRL.oracle_id!, quantity: 1, source: "scanner", addedAt: NOW.toISOString(), proxy: true });
    asked = [];
    const later = await refreshWeek(db, "c2", { now: new Date(NOW.getTime() + 3_600_000), fetchImpl });
    expect(asked).toEqual([]);
    expect(later).toMatchObject({ at: NOW.toISOString(), basedOn: "c2" });
    expect(later?.commanders[0].owned).toBe(true);
    expect(later?.cards.find((c) => c.name === "Whirl of Thought")?.owned).toBe(false);
  });

  it("keeps what it had when EDHREC is switched off, and writes nothing with no pages at all", async () => {
    process.env.EDHREC_ENABLED = "false";
    expect(await refreshWeek(db, "c1", { now: NOW, fetchImpl })).toBeUndefined();
    expect(asked).toEqual([]);
    expect((await db.select().from(meta).where(eq(meta.key, WEEK))).length).toBe(0);
    // Pages cached earlier are still used.
    await db.insert(edhrecCache).values({ key: "commanders/week", json: COMMANDERS, fetchedAt: NOW.toISOString(), status: 200 });
    expect((await refreshWeek(db, "c1", { now: NOW, fetchImpl }))?.commanders.length).toBe(2);
  });
});

describe("coming up", () => {
  const news = (releasedAt: string): NewSetNews => ({
    at: NOW.toISOString(),
    set: { code: "nau", name: "Nauctis", releasedAt },
    cards: 5,
    decks: [
      { id: 1, name: "Toski", picks: [{ oracleId: "a", name: "A", out: "x", image: "a.jpg" }, { oracleId: "b", name: "B", out: "y" }] },
      { id: 2, name: "Ghalta", picks: [{ oracleId: "a", name: "A", out: "z" }, { oracleId: "c", name: "C", out: "w" }] },
    ],
    dismissedAt: NOW.toISOString(),
  });

  it("counts the days to the next set and names a card for each deck in turn, each card once", () => {
    const c = comingUp(news("2027-02-05"), "2026-12-30")!;
    expect(c).toMatchObject({ name: "Nauctis", daysToGo: 37, out: false, cards: 5 });
    expect(c.picks).toEqual([
      { oracleId: "a", name: "A", image: "a.jpg", deck: "Toski" },
      { oracleId: "b", name: "B", image: undefined, deck: "Toski" },
      { oracleId: "c", name: "C", image: undefined, deck: "Ghalta" },
    ]);
  });

  it("stays for two weeks once the set is out, then goes", () => {
    expect(comingUp(news("2026-12-30"), "2026-12-30")).toMatchObject({ daysToGo: 0, out: true });
    expect(comingUp(news("2026-12-20"), "2026-12-30")).toMatchObject({ daysToGo: 0, out: true });
    expect(comingUp(news("2026-12-10"), "2026-12-30")).toBeUndefined();
    expect(comingUp(undefined, "2026-12-30")).toBeUndefined();
    expect(comingUp({ at: NOW.toISOString(), cards: 0, decks: [] }, "2026-12-30")).toBeUndefined();
  });
});

describe("lately", () => {
  it("counts the week's cards in, shows the newest once each, and reads a month of value", async () => {
    const at = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
    await db.insert(collectionEvents).values([
      { at: at(1), kind: "add", oracleId: TALISMAN.oracle_id!, quantity: 2 },
      { at: at(2), kind: "add", oracleId: SIGNET.oracle_id!, quantity: 1 },
      { at: at(0.5), kind: "add", oracleId: TALISMAN.oracle_id!, quantity: 1 },
      { at: at(3), kind: "import", quantity: 40, detail: "Moxfield" },
      { at: at(2.5), kind: "import", quantity: -10, detail: "Moxfield import undone" },
      // Not additions, or too long ago.
      { at: at(1), kind: "move", oracleId: SIGNET.oracle_id!, quantity: 0 },
      { at: at(1), kind: "sold", oracleId: SIGNET.oracle_id!, quantity: -1 },
      { at: at(9), kind: "add", oracleId: WHIRL.oracle_id!, quantity: 5 },
    ]);
    await db.insert(valueHistory).values([
      { date: "2026-10-01", usd: 10, copies: 1 },
      { date: "2026-12-10", usd: 100, copies: 30 },
      { date: "2026-12-29", usd: 130, copies: 34 },
    ]);
    const l = await lately(db, NOW);
    expect(l.added).toBe(34);
    expect(l.newest).toEqual([
      { oracleId: TALISMAN.oracle_id, name: "Rising Talisman", image: "Rising Talisman-s.jpg" },
      { oracleId: SIGNET.oracle_id, name: "Steady Signet", image: "Steady Signet-s.jpg" },
    ]);
    expect(l.value).toEqual([
      { date: "2026-12-10", usd: 100 },
      { date: "2026-12-29", usd: 130 },
    ]);
  });

  it("is empty, not negative, when nothing came in", async () => {
    await db.insert(collectionEvents).values({ at: NOW.toISOString(), kind: "import", quantity: -3, detail: "undone" });
    expect(await lately(db, NOW)).toEqual({ added: 0, newest: [], value: [] });
  });
});

describe("screens open the way they were left", () => {
  it("takes the address first, then what this device used last, then the screen's own view", () => {
    expect(chooseView("collection", undefined, undefined)).toBe("list");
    expect(chooseView("collection", undefined, "grid")).toBe("grid");
    expect(chooseView("collection", "list", "grid")).toBe("list");
    expect(chooseView("collection", "nonsense", "grid")).toBe("grid");
    expect(chooseView("deck", ["stacks"], "nonsense")).toBe("list");
    expect(chooseView("deck", "stacks", undefined)).toBe("stacks");
    // My decks opens as art tiles until you pick the rows.
    expect(chooseView("decks", undefined, undefined)).toBe("tiles");
    expect(chooseView("decks", undefined, "rows")).toBe("rows");
  });

  it("finds a screen's saved view among the device's cookies", () => {
    expect(savedView("deck", "theme=kitchen; view-deck=stacks; view-collection=grid")).toBe("stacks");
    expect(savedView("collection", "theme=kitchen; view-deck=stacks; view-collection=grid")).toBe("grid");
    expect(savedView("decks", "theme=kitchen")).toBeUndefined();
  });

  it("shows a row's thumbnail as the larger picture of the same printing", () => {
    expect(largePicture("https://cards.scryfall.io/small/front/a/b/abc.jpg?1")).toBe("https://cards.scryfall.io/normal/front/a/b/abc.jpg?1");
    expect(largePicture("/custom/card.png")).toBe("/custom/card.png");
  });
});
