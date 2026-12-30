import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionEvents, collectionItems, decks, games, printings, valueHistory } from "@/db/schema";
import { addCards } from "@/lib/collection/service";
import { startOfDay } from "@/lib/format";
import { keptMilestones, milestones, recentMilestones, refreshMilestones, shownMilestones, type MilestoneFacts } from "@/lib/milestones";
import { lastMonth, loadRecap, recapChoices, recapIsEmpty, recapJustDone, recapPeriod, recapStats } from "@/lib/recap";
import { seededDb } from "./helpers";

const facts = (over: Partial<MilestoneFacts> = {}): MilestoneFacts => ({ copies: 0, history: [], decks: [], games: [], ...over });
const deck = (id: number, name: string, colorIdentity: string, createdAt: string, status = "building") => ({ id, name, status, colorIdentity, createdAt });
const game = (deckId: number, playedAt: string, result: "win" | "loss" | "draw") => ({ deckId, playedAt, result });
const titles = (list: { title: string }[]) => list.map((m) => m.title);

describe("milestones", () => {
  it("dates a round number of cards by the day the count crossed it", () => {
    const f = facts({
      copies: 1040,
      firstCard: "2026-11-14",
      history: [
        { date: "2026-12-01", copies: 620 },
        { date: "2026-12-02", copies: 980 },
        { date: "2026-12-10", copies: 1040 },
      ],
    });
    const { reached, ahead } = milestones(f, null, "2026-12-30");
    const at = (id: string) => reached.find((m) => m.id === id)?.at;
    expect(at("cards-1000")).toBe("2026-12-10");
    // Already past these when the daily count began: reached, with no day to give.
    expect(at("cards-500")).toBe("");
    expect(at("cards-100")).toBe("");
    expect(at("first-card")).toBe("2026-11-14");
    expect(reached.some((m) => m.id === "cards-2500")).toBe(false);
    expect(ahead).toContainEqual({ id: "cards-2500", group: "cards", title: "2,500 cards", left: "1,460 to go" });
    // Newest first, the undated ones last.
    expect(titles(reached)).toEqual(["1,000 cards", "Your first card", "500 cards", "250 cards", "100 cards"]);
  });

  it("counts decks, the first one built, and a deck in every colour", () => {
    const some = [deck(1, "Toski", "G", "2026-11-20"), deck(2, "Atraxa", "WUBG", "2026-12-01", "built")];
    const part = milestones(facts({ decks: some }), null, "2026-12-30");
    expect(titles(part.reached)).toEqual(["Your first deck", "Your first built deck"]);
    expect(part.ahead).toContainEqual({ id: "every-colour", group: "decks", title: "A deck in every colour", left: "No red deck yet" });
    expect(part.ahead).toContainEqual({ id: "decks-5", group: "decks", title: "5 decks", left: "3 to go" });
    // The deck that brings in the last colour is the day it's reached.
    const all = milestones(facts({ decks: [...some, deck(3, "Krenko", "R", "2026-12-20")] }), null, "2026-12-30");
    expect(all.reached.find((m) => m.id === "every-colour")?.at).toBe("2026-12-20");
    const two = milestones(facts({ decks: [deck(1, "Toski", "G", "2026-11-20")] }), null, "2026-12-30");
    expect(two.ahead.find((m) => m.id === "every-colour")?.left).toBe("No white, blue, black or red deck yet");
  });

  it("counts games and wins, a run of three, and a first win with each deck", () => {
    const f = facts({
      decks: [deck(1, "Toski", "G", "2026-11-20"), deck(2, "Krenko", "R", "2026-11-21")],
      games: [game(1, "2026-12-01", "loss"), game(2, "2026-12-02", "loss"), game(1, "2026-12-03", "win"), game(1, "2026-12-07", "win"), game(1, "2026-12-09", "win"), game(2, "2026-12-10", "draw")],
    });
    const { reached, ahead } = milestones(f, null, "2026-12-30");
    const at = (id: string) => reached.find((m) => m.id === id)?.at;
    expect(at("games-1")).toBe("2026-12-01");
    expect(at("wins-1")).toBe("2026-12-03");
    // The third win of the run, on the day it was played.
    expect(at("streak-3")).toBe("2026-12-09");
    expect(reached.find((m) => m.id === "deck-win-1")).toMatchObject({ title: "First win with Toski", at: "2026-12-03" });
    expect(reached.some((m) => m.id === "deck-win-2")).toBe(false);
    expect(ahead).toContainEqual({ id: "deck-win-2", group: "games", title: "First win with Krenko", left: "2 games so far" });
    expect(ahead).toContainEqual({ id: "games-10", group: "games", title: "10 games logged", left: "4 to go" });
    expect(ahead).toContainEqual({ id: "wins-10", group: "games", title: "10 wins", left: "7 to go" });
  });

  it("gives today's date to one first noticed now, and keeps a date once it has one", () => {
    const f = facts({ decks: [deck(1, "Toski", "G", "2026-11-20", "built")] });
    // First look: built some time before, so no date.
    expect(milestones(f, null, "2026-12-30").reached.find((m) => m.id === "deck-built")?.at).toBe("");
    // Seen before without it, built since: noticed today.
    expect(milestones(f, { "decks-1": "2026-11-20" }, "2026-12-30").reached.find((m) => m.id === "deck-built")?.at).toBe("2026-12-30");
    // Kept, and the deck is later taken apart: it stays, with its day.
    const later = milestones(facts({ decks: [deck(1, "Toski", "G", "2026-11-20", "retired")] }), { "decks-1": "2026-11-20", "deck-built": "2026-12-30" }, "2027-01-15");
    expect(later.reached.find((m) => m.id === "deck-built")?.at).toBe("2026-12-30");
    // Cards sold back under a line already crossed: it stays too.
    const sold = milestones(facts({ copies: 90 }), { "cards-100": "2026-12-01" }, "2027-01-15");
    expect(sold.reached.find((m) => m.id === "cards-100")?.at).toBe("2026-12-01");
  });

  it("shows only the biggest round number passed before the list began", () => {
    const m = (id: string, at: string) => ({ id, group: "cards" as const, title: id, at });
    const reached = [m("cards-7500", "2026-12-15"), m("first-card", "2026-11-14"), m("cards-5000", ""), m("cards-2500", ""), m("cards-100", ""), m("games-10", ""), m("games-1", "2026-11-30"), m("deck-built", "")];
    expect(shownMilestones(reached).map((x) => x.id)).toEqual(["cards-7500", "first-card", "cards-5000", "games-10", "games-1", "deck-built"]);
  });

  it("picks out the week's for Today", () => {
    const reached = [
      { id: "a", group: "cards" as const, title: "1,000 cards", at: "2026-12-29" },
      { id: "b", group: "games" as const, title: "Your first win", at: "2026-12-23" },
      { id: "c", group: "decks" as const, title: "Your first deck", at: "" },
    ];
    expect(titles(recentMilestones(reached, "2026-12-30"))).toEqual(["1,000 cards"]);
    expect(titles(recentMilestones(reached, "2026-12-30", 30))).toEqual(["1,000 cards", "Your first win"]);
  });
});

describe("recap periods", () => {
  it("reads a month or a year from the address, and falls back to this month", () => {
    expect(recapPeriod("2026-12", "2027-01-03")).toEqual({ kind: "month", key: "2026-12", label: "December 2026", from: "2026-12-01", to: "2027-01-01" });
    expect(recapPeriod("2026", "2027-01-03")).toMatchObject({ kind: "year", label: "2026", from: "2026-01-01", to: "2027-01-01" });
    expect(recapPeriod(undefined, "2027-01-03").key).toBe("2027-01");
    expect(recapPeriod("2026-13", "2027-01-03").key).toBe("2027-01");
    expect(recapPeriod("last month", "2026-06-30").key).toBe("2026-06");
    expect(lastMonth("2027-01-03").key).toBe("2026-12");
    expect(lastMonth("2026-07-31").key).toBe("2026-06");
  });

  it("offers this month and the ones before it, back to when records began", () => {
    expect(recapChoices("2027-02-10", "2026-11-14").map((p) => p.key)).toEqual(["2027-02", "2027-01", "2026-12", "2027", "2026"]);
    // Nothing before the first record.
    expect(recapChoices("2026-12-30", "2026-11-14").map((p) => p.key)).toEqual(["2026-12", "2026-11", "2026"]);
    expect(recapChoices("2026-12-30", "2026-12-05").map((p) => p.key)).toEqual(["2026-12", "2026"]);
  });

  it("points Today at the month just finished for its first week only", () => {
    expect(recapJustDone("2027-01-01")?.label).toBe("December 2026");
    expect(recapJustDone("2027-01-07")?.key).toBe("2026-12");
    expect(recapJustDone("2027-01-08")).toBeUndefined();
  });

  it("starts a day at midnight in the app's time zone, either side of daylight saving", () => {
    // Sydney is eleven hours ahead in summer and ten in winter.
    expect(startOfDay("2026-12-01").toISOString()).toBe("2026-11-30T13:00:00.000Z");
    expect(startOfDay("2026-07-01").toISOString()).toBe("2026-06-30T14:00:00.000Z");
    // The day the clocks go forward (4 October 2026) still starts at its own midnight.
    expect(startOfDay("2026-10-04").toISOString()).toBe("2026-10-03T14:00:00.000Z");
    expect(startOfDay("2026-10-05").toISOString()).toBe("2026-10-04T13:00:00.000Z");
  });
});

describe("a month in cards, from the records", () => {
  let db: Db;
  let cleanup: () => void;
  let deckId: number;
  let oracle: string[];
  beforeEach(async () => {
    ({ db, cleanup } = await seededDb());
    const some = (await db.select({ id: printings.id, oracleId: printings.oracleId, usd: printings.priceUsd }).from(printings)).filter((p, i, all) => all.findIndex((x) => x.oracleId === p.oracleId) === i).slice(0, 4);
    oracle = some.map((p) => p.oracleId);
    // Four cards in the collection (their own add events are stamped now: cleared, then written by hand).
    for (const p of some) await addCards(db, [{ identity: { scryfallId: p.id }, quantity: 1, finish: "nonfoil", location: "" }], { source: "manual" });
    await db.delete(collectionEvents);
    const at = (day: string, hour = 2) => new Date(startOfDay(day).getTime() + hour * 3_600_000).toISOString();
    // The copies went in on a day of the test's own, not the real clock's.
    await db.update(collectionItems).set({ addedAt: at("2026-11-14") });
    await db.insert(collectionEvents).values([
      { at: at("2026-11-30", 23), kind: "add", oracleId: some[0].oracleId, printingId: some[0].id, quantity: 4, detail: "" },
      { at: at("2026-12-01", 0), kind: "add", oracleId: some[1].oracleId, printingId: some[1].id, quantity: 2, detail: "" },
      { at: at("2026-12-10"), kind: "add", oracleId: some[2].oracleId, printingId: some[2].id, quantity: 1, detail: "" },
      { at: at("2026-12-12"), kind: "import", oracleId: null, printingId: null, quantity: 30, detail: "" },
      { at: at("2026-12-15"), kind: "sold", oracleId: some[2].oracleId, printingId: some[2].id, quantity: -1, priceUsd: 4.5, detail: "" },
      { at: at("2026-12-31", 23), kind: "add", oracleId: some[3].oracleId, printingId: some[3].id, quantity: 1, detail: "" },
      { at: at("2027-01-01", 0), kind: "add", oracleId: some[0].oracleId, printingId: some[0].id, quantity: 9, detail: "" },
    ]);
    const [d] = await db
      .insert(decks)
      .values({ name: "Toski", commanderOracleId: some[0].oracleId, colorIdentity: "G", status: "built", createdAt: at("2026-12-05"), updatedAt: at("2026-12-05") })
      .returning();
    deckId = d.id;
    await db.insert(games).values([
      { deckId, playedAt: "2026-11-30", result: "win", players: 4, notes: "", createdAt: at("2026-11-30") },
      { deckId, playedAt: "2026-12-01", result: "win", players: 4, notes: "", createdAt: at("2026-12-01") },
      { deckId, playedAt: "2026-12-20", result: "loss", players: 4, notes: "", createdAt: at("2026-12-20") },
      { deckId, playedAt: "2027-01-01", result: "win", players: 4, notes: "", createdAt: at("2027-01-01") },
    ]);
    await db.insert(valueHistory).values([
      { date: "2026-11-30", usd: 100, copies: 4 },
      { date: "2026-12-01", usd: 120, copies: 6 },
      { date: "2026-12-31", usd: 180.5, copies: 38 },
      { date: "2027-01-01", usd: 500, copies: 47 },
    ]);
  });
  afterEach(() => cleanup());

  it("counts only what happened in the month, by the app's own days", async () => {
    const r = await loadRecap(db, recapPeriod("2026-12", "2027-01-03"));
    // 2 + 1 + 30 + 1: the add late on 30 November and the one on 1 January are other months'.
    expect(r.added).toBe(34);
    expect(r.different).toBe(3);
    expect(r.sold).toEqual({ copies: 1, usd: 4.5 });
    expect(r.games).toMatchObject({ played: 2, wins: 1, decks: [{ deckId, name: "Toski", played: 2, wins: 1 }] });
    expect(r.newDecks).toEqual([{ id: deckId, name: "Toski" }]);
    expect(r.value).toEqual({ from: 120, to: 180.5 });
    expect(r.top.map((c) => c.oracleId).sort()).toEqual([oracle[1], oracle[2], oracle[3]].sort());
    expect(recapIsEmpty(r)).toBe(false);
    const stats = recapStats(r, (usd) => `US$${usd.toFixed(2)}`);
    expect(stats.map((s) => `${s.value} ${s.label}`)).toEqual(["34 cards added", "2 games played", "1 win", "1 new deck", "+US$60.50 collection value", "1 card sold"]);
    // With prices hidden the value isn't mentioned.
    expect(recapStats(r).some((s) => s.label === "collection value")).toBe(false);
  });

  it("adds a year up, and has nothing for a month with no records", async () => {
    const year = await loadRecap(db, recapPeriod("2026", "2027-01-03"));
    expect(year.added).toBe(38);
    expect(year.games.played).toBe(3);
    const quiet = await loadRecap(db, recapPeriod("2026-08", "2027-01-03"));
    expect(recapIsEmpty(quiet)).toBe(true);
    expect(recapStats(quiet)).toEqual([]);
  });

  it("keeps the milestones it works out, and lists the month's in its recap", async () => {
    expect(await keptMilestones(db)).toEqual({ reached: [], due: true });
    const first = await refreshMilestones(db, new Date("2027-01-02T03:00:00Z"));
    const at = (id: string) => first.reached.find((m) => m.id === id)?.at;
    expect(at("games-1")).toBe("2026-11-30");
    expect(at(`deck-win-${deckId}`)).toBe("2026-11-30");
    expect(at("decks-1")).toBe("2026-12-05");
    expect(at("first-card")).toBe("2026-11-14");
    // Built before the list was first made: no day.
    expect(at("deck-built")).toBe("");
    const kept = await keptMilestones(db);
    expect(kept.due).toBe(false);
    expect(kept.reached).toEqual(first.reached);
    const december = await loadRecap(db, recapPeriod("2026-12", "2027-01-03"));
    expect(december.firsts.map((m) => m.id)).toEqual(["decks-1"]);

    // A deck deleted later: its first win stays on the list as it was kept, and the change makes the list due.
    await db.delete(decks);
    expect((await keptMilestones(db)).due).toBe(true);
    const after = await refreshMilestones(db, new Date("2027-01-09T03:00:00Z"));
    expect(after.reached.find((m) => m.id === `deck-win-${deckId}`)).toMatchObject({ title: "First win with Toski", at: "2026-11-30" });
    expect(after.reached.find((m) => m.id === "decks-1")?.at).toBe("2026-12-05");
  });
});
