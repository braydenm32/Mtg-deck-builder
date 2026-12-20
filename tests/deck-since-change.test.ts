import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import type { SnapshotRow } from "@/db/schema";
import { recordVersion, snapshotRows } from "@/lib/deck/history";
import { cardsChanged, lastChange, recordWords, sinceChange, unkeptVersion } from "@/lib/deck/since-change";
import { tempDb } from "./helpers";

const row = (name: string, quantity = 1, board = "main") => ({ oracleId: name, name, quantity, board, role: "other", acquire: null, locked: false, addedBy: "builder", reason: "" });
const rows = (names: string[]) => snapshotRows(names.map((n) => row(n)));
const BEFORE = rows(["Sol Ring", "Cultivate", "Beast Within", "Eternal Witness", "Lightning Bolt"]);
// Two out (Cultivate, Lightning Bolt), three in: three cards changed.
const AFTER = rows(["Sol Ring", "Beast Within", "Eternal Witness", "Farseek", "Chaos Warp", "Grizzly Bears"]);

const game = (result: "win" | "loss" | "draw", createdAt: string) => ({ result, players: 4, createdAt });

describe("record since the last change", () => {
  it("counts cards changed as the larger of in and out", () => {
    expect(cardsChanged(BEFORE, AFTER)).toBe(3);
    expect(cardsChanged(BEFORE, BEFORE)).toBe(0);
    // The Maybe list isn't the deck.
    expect(cardsChanged(BEFORE, [...BEFORE, ...snapshotRows([row("Doubling Season", 1, "maybe")])])).toBe(0);
  });

  it("adds up the games logged after the change", () => {
    const games = [game("win", "2026-12-14T09:00:00Z"), game("loss", "2026-12-13T09:00:00Z"), game("win", "2026-12-12T11:00:00Z"), game("loss", "2026-12-10T09:00:00Z")];
    const s = sinceChange(games, { at: "2026-12-12T10:00:00Z", cards: 6 })!;
    expect(s.record).toMatchObject({ played: 3, wins: 2, losses: 1 });
    expect(s.before).toBe(1);
    expect(recordWords(s.record)).toBe("2 wins, 1 loss");
    // Every game came after the change: the whole record already says it.
    expect(sinceChange(games, { at: "2026-12-01T00:00:00Z", cards: 6 })).toBeUndefined();
    expect(sinceChange(games, undefined)).toBeUndefined();
  });
});

describe("the deck's last change, from its history", () => {
  let db: Db;
  let cleanup: () => void;
  beforeAll(async () => ({ db, cleanup } = await tempDb()));
  afterAll(() => cleanup());

  it("reads the change between the two newest versions, or now when the deck has changed since", async () => {
    const asRows = (r: SnapshotRow[]) => r.map((x) => ({ ...x, roles: x.roles ?? null, tags: x.tags ?? null }));
    await recordVersion(db, 1, "changes", { rows: asRows(BEFORE), now: new Date("2026-12-01T10:00:00Z") });
    expect(await lastChange(db, 1, BEFORE)).toBeUndefined();
    await recordVersion(db, 1, "changes", { rows: asRows(AFTER), now: new Date("2026-12-12T10:00:00Z") });
    expect(await lastChange(db, 1, AFTER)).toEqual({ at: "2026-12-12T10:00:00.000Z", cards: 3 });
    expect(await unkeptVersion(db, 1, AFTER)).toBeUndefined();

    // Rebuilt just now, not kept yet: the change is now, and History shows it at the top.
    const now = new Date("2026-12-20T08:00:00Z");
    expect(await lastChange(db, 1, BEFORE, now)).toEqual({ at: now.toISOString(), cards: 3 });
    const top = await unkeptVersion(db, 1, BEFORE, now);
    expect(top).toMatchObject({ current: true, cards: 5 });
    expect(top?.added.map((c) => c.name)).toEqual(["Cultivate", "Lightning Bolt"]);
    expect(top?.removed.map((c) => c.name)).toEqual(["Chaos Warp", "Farseek", "Grizzly Bears"]);
  });
});
