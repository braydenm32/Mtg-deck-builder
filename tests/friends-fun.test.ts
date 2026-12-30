import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, games } from "@/db/schema";
import { addCards } from "@/lib/collection/service";
import { artGuess, choicesFor, kindOf } from "@/lib/collection/guess";
import { friendLine, friendsOf, gamesWith, knownFriends, renameFriend, renameInPod } from "@/lib/deck/friends";
import { cleanPod, listGames, logGame, podSchema } from "@/lib/deck/games";
import { gameEnd, namedPlayers, newGame, renamePlayer } from "@/lib/deck/life";
import { tablePairs } from "@/lib/deck/pod";
import { randomCommander } from "@/lib/deck/random-commander";
import { createDeck } from "@/lib/deck/store";
import { against, gameSummary } from "@/lib/deck/table";
import { pickTonight, tonightPool, tonightWeight } from "@/lib/deck/tonight";
import { ownedFrom, pivot, seeded, shuffled } from "@/lib/pick";
import { seededDb } from "./helpers";

/* Step 4 of the additions: friends at the table, which deck tonight, a random commander, name the card. */

type G = { result: "win" | "loss" | "draw"; playedAt: string; pod: ReturnType<typeof cleanPod> };
const game = (result: G["result"], playedAt: string, opponents: string[], who: string[]): G => ({ result, playedAt, pod: cleanPod({ opponents, who }, 4) });

describe("who was at the table", () => {
  it("keeps a player's name and commander in the same place, and drops a place with neither", () => {
    expect(cleanPod({ opponents: ["Krenko, Mob Boss", "", " "], who: ["", "Sam", ""] }, 4)).toEqual({ opponents: ["Krenko, Mob Boss", ""], who: ["", "Sam"] });
    // Commanders alone are kept as they always were: blanks closed up, no list of names.
    expect(cleanPod({ opponents: ["", "Atraxa, Praetors' Voice", "Krenko, Mob Boss"] }, 4)).toEqual({ opponents: ["Atraxa, Praetors' Voice", "Krenko, Mob Boss"] });
    // Names alone need no commanders.
    expect(cleanPod({ who: ["Sam", "Alex"] }, 4)).toEqual({ who: ["Sam", "Alex"] });
    // Never more than the other players.
    expect(tablePairs({ who: ["A", "B", "C", "D"] }, 2)).toHaveLength(2);
  });

  it("logs the game when the names can't be read", () => {
    const parsed = podSchema.parse({ seat: 2, opponents: ["Krenko, Mob Boss"], who: "Sam" });
    expect(parsed).toEqual({ seat: 2, opponents: ["Krenko, Mob Boss"] });
  });

  it("says who a game was against", () => {
    expect(against(cleanPod({ opponents: ["Krenko, Mob Boss", "", "Meren of Clan Nel Toth"], who: ["Sam", "Alex", ""] }, 4))).toBe("Sam (Krenko, Mob Boss), Alex, Meren of Clan Nel Toth");
    expect(against(null)).toBe("");
  });
});

describe("the life counter's names", () => {
  it("names a tile, and gives the name back as Player N when it's cleared", () => {
    let g = renamePlayer(newGame(4), 2, "  Sam ");
    expect(g.players.map((p) => p.name)).toEqual(["You", "Player 2", "Sam", "Player 4"]);
    expect(namedPlayers(g)).toEqual(["", "Sam", ""]);
    g = renamePlayer(g, 2, " ");
    expect(g.players[2].name).toBe("Player 3");
    // Your own tile stays "You".
    expect(renamePlayer(g, 0, "Me").players[0].name).toBe("You");
  });

  it("puts the names said when logging into the summary", () => {
    const g = renamePlayer(newGame(3), 1, "Sam");
    const end = gameEnd(g, [undefined, "Krenko, Mob Boss"], [undefined, "", "Alex"]);
    expect(end.players.map((p) => p.name)).toEqual(["You", "Sam", "Alex"]);
    const summary = gameSummary({ result: "win", turns: 8, players: 3, pod: { end } });
    expect(summary?.rows.map((r) => r.name)).toContain("Alex");
  });
});

describe("friends", () => {
  const all = [
    game("win", "2026-12-20", ["Krenko, Mob Boss", "Atraxa, Praetors' Voice"], ["Sam", "Alex"]),
    game("loss", "2026-12-27", ["Krenko, Mob Boss"], ["sam"]),
    game("win", "2026-12-28", ["Meren of Clan Nel Toth", ""], ["SAM", "Jo"]),
    game("draw", "2026-11-02", ["The Ur-Dragon"], []),
  ];

  it("counts each person once whatever the capitals, with what they played and how you did", () => {
    const friends = friendsOf(all);
    expect(friends.map((f) => f.name)).toEqual(["SAM", "Jo", "Alex"]);
    const sam = friends[0];
    expect(sam).toMatchObject({ played: 3, wins: 2, losses: 1, draws: 0, last: "2026-12-28" });
    expect(sam.commanders).toEqual([
      { name: "Krenko, Mob Boss", played: 2, wins: 1 },
      { name: "Meren of Clan Nel Toth", played: 1, wins: 1 },
    ]);
    // Jo was named without a commander.
    expect(friends[1]).toMatchObject({ name: "Jo", played: 1, wins: 1, commanders: [] });
    expect(friendLine(sam)).toBe("3 games · you won 2");
    expect(gamesWith(all, "sam")).toHaveLength(3);
    expect(gamesWith(all, "Nobody")).toHaveLength(0);
  });

  it("changes a name in the pod and on the summary's tile", () => {
    const pod = { who: ["Sam", "Alex"], end: { players: [{ name: "Sam", life: 40 }, { name: "sam", life: 0 }, { name: "Alex", life: 3 }] } };
    const next = renameInPod(pod, "SAM", "Samantha");
    expect(next?.who).toEqual(["Samantha", "Alex"]);
    // Your own tile is never a friend, whatever it says.
    expect(next?.end?.players.map((p) => p.name)).toEqual(["Sam", "Samantha", "Alex"]);
    expect(renameInPod(pod, "Jo", "Joanne")).toBeUndefined();
    expect(renameInPod(null, "Sam", "S")).toBeUndefined();
  });

  describe("in the database", () => {
    let db: Db;
    let deckId: number;
    let cleanup: () => void;
    afterEach(() => cleanup());
    beforeEach(async () => {
      ({ db, cleanup } = await seededDb());
      const commander = (await db.all<{ oracle_id: string }>(sql`SELECT oracle_id FROM cards WHERE can_be_commander = 1 AND legal_commander = 'legal' ORDER BY name LIMIT 1`))[0];
      deckId = (await createDeck(db, { name: "Test", commanderOracleId: commander.oracle_id })).id;
      await logGame(db, deckId, { playedAt: "2026-12-20", result: "win", players: 4, notes: "", pod: { opponents: ["Krenko, Mob Boss", ""], who: ["Sam", "Alex"] } });
      await logGame(db, deckId, { playedAt: "2026-12-27", result: "loss", players: 3, notes: "", pod: { who: ["Samm"] } });
      await logGame(db, deckId, { playedAt: "2026-12-28", result: "loss", players: 4, notes: "" });
    });

    it("offers the people in your latest games, newest first", async () => {
      expect(await knownFriends(db)).toEqual(["Samm", "Sam", "Alex"]);
    });

    it("puts two spellings together, in every game", async () => {
      expect(await renameFriend(db, "samm", "Sam")).toBe(1);
      const friends = friendsOf(await listGames(db));
      expect(friends.map((f) => [f.name, f.played])).toEqual([
        ["Sam", 2],
        ["Alex", 1],
      ]);
      // The game with no pod is untouched.
      expect((await db.select().from(games)).filter((g) => g.pod === null)).toHaveLength(1);
      await expect(renameFriend(db, "Nobody", "Somebody")).rejects.toThrow(/No game has that name/);
    });
  });
});

describe("which deck tonight", () => {
  const decks = [
    { id: 1, status: "built", lastPlayed: "2026-12-29" },
    { id: 2, status: "built", lastPlayed: "2026-10-01" },
    { id: 3, status: "built" },
    { id: 4, status: "idea" },
    { id: 5, status: "retired" },
  ];

  it("deals from the decks built or being built, and failing those anything not retired", () => {
    expect(tonightPool(decks).map((d) => d.id)).toEqual([1, 2, 3]);
    expect(tonightPool([{ id: 1, status: "building" }, { id: 2, status: "idea" }, { id: 3, status: "built" }]).map((d) => d.id)).toEqual([1, 3]);
    expect(tonightPool([{ id: 2, status: "idea" }, { id: 5, status: "retired" }]).map((d) => d.id)).toEqual([2]);
  });

  it("leans towards a deck that hasn't been out lately", () => {
    expect(tonightWeight("2026-12-30", "2026-12-30")).toBe(1);
    expect(tonightWeight("2026-12-09", "2026-12-30")).toBe(4);
    expect(tonightWeight("2026-01-01", "2026-12-30")).toBe(7);
    expect(tonightWeight(undefined, "2026-12-30")).toBe(7);
    // A date from the future (a device's clock) is no worse than today.
    expect(tonightWeight("2027-01-05", "2026-12-30")).toBe(1);
    // Over the whole run of the dice, the deck played yesterday comes up least.
    const dealt = Array.from({ length: 200 }, (_, i) => pickTonight(decks, "2026-12-30", i / 200)!.id);
    const times = (id: number) => dealt.filter((d) => d === id).length;
    expect(times(1)).toBeLessThan(times(2));
    expect(times(2)).toBe(times(3));
    expect(times(4) + times(5)).toBe(0);
  });

  it("never deals the same deck twice running when there's another", () => {
    for (let i = 0; i < 20; i++) expect(pickTonight(decks, "2026-12-30", i / 20, 3)!.id).not.toBe(3);
    expect(pickTonight([{ id: 9, status: "built" }], "2026-12-30", 0.5, 9)?.id).toBe(9);
    expect(pickTonight([], "2026-12-30", 0.5)).toBeUndefined();
  });
});

describe("picking from your cards", () => {
  it("runs the same for the same seed", () => {
    const a = seeded("name-the-card|2026-12-30|0");
    const b = seeded("name-the-card|2026-12-30|0");
    const c = seeded("name-the-card|2026-12-31|0");
    const first = pivot(a);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(pivot(b)).toBe(first);
    expect(pivot(c)).not.toBe(first);
    expect(shuffled([1, 2, 3, 4, 5], seeded("x")).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("offers names of the card's own kind first", () => {
    expect(kindOf("Legendary Creature — Goblin Warrior")).toBe("Creature");
    expect(kindOf("Artifact Creature — Golem")).toBe("Creature");
    expect(kindOf("Tribal Instant — Goblin")).toBe("Instant");
    const answer = { name: "Krenko, Mob Boss", type_line: "Legendary Creature — Goblin Warrior" };
    const others = [
      { name: "Sol Ring", type_line: "Artifact" },
      { name: "Krenko, Mob Boss", type_line: "Legendary Creature — Goblin Warrior" },
      { name: "Command Tower", type_line: "Land" },
      { name: "Goblin Matron", type_line: "Creature — Goblin" },
      { name: "Lightning Bolt", type_line: "Instant" },
      { name: "Siege-Gang Commander", type_line: "Creature — Goblin" },
    ];
    const choices = choicesFor(answer, others, seeded("a"))!;
    expect([...choices].sort()).toEqual(["Goblin Matron", "Krenko, Mob Boss", "Siege-Gang Commander", "Sol Ring"]);
    // Too few other names: no round.
    expect(choicesFor(answer, others.slice(0, 3), seeded("a"))).toBeUndefined();
  });

  describe("in the database", () => {
    let db: Db;
    const opened: (() => void)[] = [];
    afterEach(() => opened.splice(0).forEach((close) => close()));
    const fresh = async () => {
      const t = await seededDb();
      opened.push(t.cleanup);
      return t.db;
    };
    beforeEach(async () => {
      db = await fresh();
      const some = await db.all<{ id: string }>(sql`SELECT p.id FROM printings p JOIN cards c ON c.oracle_id = p.oracle_id WHERE p.image_normal LIKE 'https://cards.scryfall.io/%' AND c.type_line NOT LIKE 'Basic %' ORDER BY p.id LIMIT 40`);
      await addCards(
        db,
        some.map((p) => ({ identity: { scryfallId: p.id }, quantity: 1, finish: "nonfoil" as const, location: "" })),
        { source: "manual" },
      );
    });

    it("walks the collection's index rather than reading every card", async () => {
      const plan = await db.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN SELECT ci.oracle_id FROM collection_items ci CROSS JOIN cards c ON c.oracle_id = ci.oracle_id LEFT JOIN printings p ON p.id = ci.printing_id WHERE ci.oracle_id >= ${"8"} AND (c.can_be_commander = 1) ORDER BY ci.oracle_id LIMIT 1`,
      );
      const said = plan.map((r) => r.detail).join(" | ");
      expect(said).toMatch(/collection_oracle_idx/);
      expect(said).not.toMatch(/SCAN (c|cards|p|printings)\b/);
      expect(said).not.toMatch(/TEMP B-TREE/);
    });

    it("finds a card for each made-up id, going round past the end", async () => {
      const rows = await ownedFrom<{ oracle_id: string }>(db, ["00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"], sql`ci.oracle_id`, sql`1 = 1`);
      const ids = (await db.select({ id: collectionItems.oracleId }).from(collectionItems)).map((r) => r.id).sort();
      // The first id lands on your first card; one past your last card goes round to it too.
      expect(rows.map((r) => r.oracle_id)).toEqual([ids[0], ids[0]]);
      expect(await ownedFrom(db, ["0"], sql`ci.oracle_id`, sql`1 = 0`)).toEqual([]);
    });

    it("gives the same card to name all day, and another tomorrow or next round", async () => {
      const today = await artGuess(db, "2026-12-30");
      expect(today).not.toBeNull();
      expect(await artGuess(db, "2026-12-30")).toEqual(today);
      expect(today!.choices).toHaveLength(4);
      expect(new Set(today!.choices).size).toBe(4);
      expect(today!.choices).toContain(today!.name);
      expect(today!.art).toContain("/art_crop/");
      const others = await Promise.all([artGuess(db, "2026-12-31"), artGuess(db, "2026-12-30", 1), artGuess(db, "2026-12-30", 2), artGuess(db, "2027-01-01")]);
      expect(others.some((g) => g && g.name !== today!.name)).toBe(true);
    });

    it("has no round for a collection too small to choose from", async () => {
      expect(await artGuess(await fresh(), "2026-12-30")).toBeNull();
    });

    it("deals one of your commanders, the ones with no deck first, and not the same twice running", async () => {
      const mine = await db.all<{ oracle_id: string }>(
        sql`SELECT DISTINCT ci.oracle_id FROM collection_items ci JOIN cards c ON c.oracle_id = ci.oracle_id WHERE c.can_be_commander = 1 AND c.legal_commander = 'legal' ORDER BY ci.oracle_id`,
      );
      if (mine.length < 2) {
        // Make sure there are commanders to deal, whatever the first forty printings were.
        const more = await db.all<{ id: string }>(
          sql`SELECT p.id FROM printings p JOIN cards c ON c.oracle_id = p.oracle_id WHERE c.can_be_commander = 1 AND c.legal_commander = 'legal' GROUP BY c.oracle_id ORDER BY p.id LIMIT 3`,
        );
        await addCards(
          db,
          more.map((p) => ({ identity: { scryfallId: p.id }, quantity: 1, finish: "nonfoil" as const, location: "" })),
          { source: "manual" },
        );
      }
      const owned = new Set(
        (
          await db.all<{ oracle_id: string }>(
            sql`SELECT DISTINCT ci.oracle_id FROM collection_items ci JOIN cards c ON c.oracle_id = ci.oracle_id WHERE c.can_be_commander = 1 AND c.legal_commander = 'legal'`,
          )
        ).map((r) => r.oracle_id),
      );
      expect(owned.size).toBeGreaterThan(1);
      const first = await randomCommander(db, { rand: seeded("one") });
      expect(first && owned.has(first.oracleId)).toBe(true);
      expect(first?.reason).toBe("One of yours, with no deck yet.");
      for (const seed of ["a", "b", "c", "d", "e"]) expect((await randomCommander(db, { rand: seeded(seed), not: first!.oracleId }))?.oracleId).not.toBe(first!.oracleId);
      // With a deck for every commander but one, that one is what's dealt.
      const [keep, ...rest] = [...owned];
      for (const id of rest) await createDeck(db, { name: "Has a deck", commanderOracleId: id });
      for (const seed of ["f", "g", "h"]) expect((await randomCommander(db, { rand: seeded(seed) }))?.oracleId).toBe(keep);
      // None owned at all: nothing to deal.
      expect(await randomCommander(await fresh(), { rand: seeded("none") })).toBeNull();
    });
  });
});
