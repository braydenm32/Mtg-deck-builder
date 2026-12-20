import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { artTags, cards, meta, oracleTags, printings } from "@/db/schema";
import { FIXTURE, tempDb } from "./helpers";

// A hosted database (Turso): the sync takes its batch path, one round trip per 2,000 rows.
vi.mock("@/db/client", async (orig) => ({ ...(await orig<typeof import("@/db/client")>()), isRemote: () => true }));

// Scryfall's bulk-data list, pointing at local files (readBulk reads paths as well as URLs).
const bulk = vi.hoisted(() => ({ files: {} as Record<string, string>, updatedAt: "2026-12-09T22:00:00.000+00:00" }));
vi.mock("@/lib/scryfall/client", async (orig) => ({
  ...(await orig<typeof import("@/lib/scryfall/client")>()),
  listBulkData: async () =>
    Object.entries(bulk.files).map(([type, file]) => ({ type, updated_at: bulk.updatedAt, jsonl_download_uri: file })),
}));

const { syncCards, readCheckpoint } = await import("@/lib/cards/sync");
const { cardDataState, needsRefresh, refreshCardData, lockCardData } = await import("@/lib/cards/refresh");

const ROWS = 4500; // three batches of up to 2,000
let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-resume-"));
  // Many distinct cards, each with its own oracle ID, made from the fixture's.
  const base = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, unknown>[];
  const lines: string[] = [];
  const oracles: string[] = [];
  for (let i = 0; i < ROWS; i++) {
    const c = base[i % base.length];
    const oracle = randomUUID();
    oracles.push(oracle);
    lines.push(JSON.stringify({ ...c, id: randomUUID(), oracle_id: oracle, name: `${c.name} ${i}`, card_faces: undefined }));
  }
  fs.writeFileSync(path.join(dir, "cards.jsonl"), lines.join("\n"));
  const tags = Array.from({ length: 1200 }, (_, i) => ({ object: "tag", id: `t${i}`, slug: `tag-${i}`, label: `tag ${i}`, type: "illustration", taggings: [] }));
  fs.writeFileSync(path.join(dir, "tags.jsonl"), tags.map((t) => JSON.stringify(t)).join("\n"));
  // What each card does: removal (with a narrower tag under it) for three of the cards.
  const otags = [
    { object: "tag", id: "o1", slug: "removal", label: "removal", type: "oracle", child_ids: ["o2"], taggings: [{ oracle_id: oracles[0] }] },
    { object: "tag", id: "o2", slug: "removal-creature", label: "removal-creature", type: "oracle", taggings: [{ oracle_id: oracles[1] }, { oracle_id: oracles[2] }] },
  ];
  fs.writeFileSync(path.join(dir, "otags.jsonl"), otags.map((t) => JSON.stringify(t)).join("\n"));
  bulk.files = { oracle_cards: path.join(dir, "cards.jsonl"), default_cards: path.join(dir, "cards.jsonl"), art_tags: path.join(dir, "tags.jsonl"), oracle_tags: path.join(dir, "otags.jsonl") };
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let db: Db;
let cleanup: () => void;
beforeEach(async () => ({ db, cleanup } = await tempDb()));
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

const count = async (table: typeof cards | typeof printings | typeof artTags | typeof oracleTags) => (await db.select({ n: sql<number>`count(*)` }).from(table))[0].n;

describe("a card download that doesn't fit in one server run", () => {
  it("stops at its deadline and carries on from the checkpoint, without writing rows twice", async () => {
    // A deadline already passed: the run writes one batch (every run makes headway), then stops.
    const first = await syncCards(db, { maxAgeHours: 20, control: { deadline: Date.now() - 1 } });
    expect(first.paused).toBe(true);
    expect(await readCheckpoint(db)).toMatchObject({ stage: "oracle_cards", rows: 2000 });
    expect(await count(cards)).toBe(2000);

    const batch = vi.spyOn(db, "batch");
    const rest = await syncCards(db, { maxAgeHours: 20 });
    expect(rest.paused).toBeUndefined();
    expect(await count(cards)).toBe(ROWS);
    expect(await count(printings)).toBe(ROWS);
    // 2 more oracle batches + 3 printing batches + 2 "done" marks + 16 finishing slices: nothing rewritten.
    expect(batch).toHaveBeenCalledTimes(2 + 3 + 2 + 16);
    expect(await readCheckpoint(db)).toBeUndefined();
    // The finishing pass ran over every card.
    const [{ unpriced }] = await db.select({ unpriced: sql<number>`count(*)` }).from(cards).where(sql`paper = 0`);
    expect(unpriced).toBe(0);
  });

  it("carries on after a run that was cut off mid-way (no clean stop)", async () => {
    const real = db.batch.bind(db);
    let calls = 0;
    vi.spyOn(db, "batch").mockImplementation(async (items) => {
      // The server run ends during the sixth batch: three of cards, their done mark, then the second of the printings.
      if (++calls === 6) throw new Error("FUNCTION_INVOCATION_TIMEOUT");
      return real(items as Parameters<typeof real>[0]);
    });
    await expect(syncCards(db, { maxAgeHours: 20 })).rejects.toThrow();
    expect(await readCheckpoint(db)).toMatchObject({ stage: "default_cards", rows: 2000 });
    vi.restoreAllMocks();

    await syncCards(db, { maxAgeHours: 20 });
    expect(await count(printings)).toBe(ROWS);
    expect(await readCheckpoint(db)).toBeUndefined();
  });

  it("starts the printings over when Scryfall has published a newer file since", async () => {
    // Part way through the printings.
    while ((await readCheckpoint(db))?.stage !== "default_cards") await syncCards(db, { maxAgeHours: 20, control: { deadline: Date.now() - 1 } });
    const before = bulk.updatedAt;
    bulk.updatedAt = "2026-12-10T22:00:00.000+00:00";
    try {
      await syncCards(db, { maxAgeHours: 20 });
      expect(await count(printings)).toBe(ROWS);
      const [row] = await db.select().from(meta).where(eq(meta.key, "bulk:default_cards:updated_at"));
      expect(row.value).toBe(bulk.updatedAt);
    } finally {
      bulk.updatedAt = before;
    }
  });
});

describe("refreshing card data in the app", () => {
  it("reports a stopped download as paused, with how far it got, and wants another run", async () => {
    const r = await refreshCardData(db, { budgetMs: -1 });
    expect(r).toEqual({ started: true, ok: true, paused: true });
    const state = await cardDataState(db);
    expect(state.runningSince).toBeUndefined();
    expect(state.paused).toBe(true);
    expect(state.progress).toEqual({ stage: "oracle_cards", rows: 2000 });
    expect(needsRefresh(state)).toBe(true);
  });

  it("finishes over several runs, art and oracle tags included, and then has nothing left to do", async () => {
    for (let i = 0; i < 40; i++) {
      const r = await refreshCardData(db, { budgetMs: -1 });
      expect(r.started && r.ok).toBe(true);
      if (r.started && r.ok && !r.paused) break;
    }
    const state = await cardDataState(db);
    expect(state.paused).toBeUndefined();
    expect(state.progress).toBeUndefined();
    expect(state.lastSync).toBe(bulk.updatedAt);
    expect(state.outdated).toBeUndefined();
    expect(await count(cards)).toBe(ROWS);
    expect(await count(printings)).toBe(ROWS);
    expect(await count(artTags)).toBe(1200);
    expect(await count(oracleTags)).toBe(2);
    const [tagged] = await db.select({ n: sql<number>`count(*)` }).from(cards).where(sql`otags is not null`);
    expect(tagged.n).toBe(3);
    expect(state.oracleTagsDue).toBeUndefined();
    // Judged a day after the data's own date, not against today's: the fixed date above would
    // otherwise count as "over a week old" once the calendar passes it.
    expect(needsRefresh(state, Date.parse(bulk.updatedAt) + 86_400_000)).toBe(false);
  });

  it("runs one download at a time, and frees the lock of a run that stopped beating", async () => {
    expect(await lockCardData(db)).toBe(true);
    expect(await lockCardData(db)).toBe(false);
    expect((await cardDataState(db)).runningSince).toBeDefined();
    expect(await refreshCardData(db)).toEqual({ started: false, reason: "running" });
    // The run was cut off: its last heartbeat is four minutes old.
    await db.update(meta).set({ value: new Date(Date.now() - 4 * 60_000).toISOString() }).where(eq(meta.key, "sync:running"));
    expect((await cardDataState(db)).runningSince).toBeUndefined();
    expect(await lockCardData(db)).toBe(true);
  });
});
