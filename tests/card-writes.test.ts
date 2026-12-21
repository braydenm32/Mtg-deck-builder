import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, meta, printings } from "@/db/schema";
import { toCardRow, toPrintingRow, type CardRow, type PrintingRow } from "@/lib/cards/rows";
import { upsertCards, upsertPrintings } from "@/lib/cards/store";
import { syncCards } from "@/lib/cards/sync";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { bulkWrite, COLLECTION_VERSION, versionOf } from "@/lib/versions";
import { FIXTURE, tempDb } from "./helpers";

/*
 * The free database plan counts every row written (10 million a month, then it blocks the
 * database). A card download must write the rows that changed and no others, and move the
 * collection's version once a batch, not once a row.
 */

const base = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as ScryfallCard[];
const paper = base.filter((c) => !c.digital && c.oracle_id);

let db: Db;
let cleanup: () => void;
beforeEach(async () => ({ db, cleanup } = await tempDb()));
afterEach(() => cleanup());

/** Count every row written to a table from now on (insert, update or delete), triggers' writes included. */
async function countWrites(tables: string[]) {
  await db.run(sql`CREATE TABLE IF NOT EXISTS _w (t text PRIMARY KEY, n integer NOT NULL)`);
  for (const t of tables) {
    await db.run(sql`INSERT OR REPLACE INTO _w VALUES (${t}, 0)`);
    for (const ev of ["INSERT", "UPDATE", "DELETE"]) {
      await db.run(sql.raw(`CREATE TRIGGER IF NOT EXISTS _w_${t}_${ev} AFTER ${ev} ON ${t} BEGIN UPDATE _w SET n = n + 1 WHERE t = '${t}'; END`));
    }
  }
  return {
    reset: () => db.run(sql`UPDATE _w SET n = 0`),
    read: async () => Object.fromEntries((await db.all<{ t: string; n: number }>(sql`SELECT t, n FROM _w`)).map((r) => [r.t, Number(r.n)])) as Record<string, number>,
  };
}

const cardRows = (list: ScryfallCard[], now: string) => list.map((c) => toCardRow(c, now)).filter((r): r is CardRow => !!r);
const printingRows = (list: ScryfallCard[], now: string) => list.map((c) => toPrintingRow(c, now)).filter((r): r is PrintingRow => !!r);

describe("card and printing upserts write only what changed", () => {
  it("a second load of the same data writes nothing and keeps each row's own time", async () => {
    await upsertCards(db, cardRows(paper, "2026-12-01T00:00:00.000Z"));
    await upsertPrintings(db, printingRows(paper, "2026-12-01T00:00:00.000Z"));
    const w = await countWrites(["cards", "printings"]);
    await upsertCards(db, cardRows(paper, "2026-12-02T00:00:00.000Z"));
    await upsertPrintings(db, printingRows(paper, "2026-12-02T00:00:00.000Z"));
    expect(await w.read()).toEqual({ cards: 0, printings: 0 });
    const stamps = await db.all<{ at: string }>(sql`SELECT DISTINCT updated_at AS at FROM printings`);
    expect(stamps.map((s) => s.at)).toEqual(["2026-12-01T00:00:00.000Z"]);
  });

  it("a printing whose price moved is the only one written", async () => {
    await upsertPrintings(db, printingRows(paper, "2026-12-01T00:00:00.000Z"));
    const w = await countWrites(["printings"]);
    const moved = { ...paper[0], prices: { ...paper[0].prices, usd: "123.45" } };
    await upsertPrintings(db, printingRows([moved, ...paper.slice(1)], "2026-12-02T00:00:00.000Z"));
    expect((await w.read()).printings).toBe(1);
    const [row] = await db.select().from(printings).where(eq(printings.id, paper[0].id));
    expect(row.priceUsd).toBe(123.45);
    expect(row.updatedAt).toBe("2026-12-02T00:00:00.000Z");
  });

  it("a card is written for a rule change, and for a rank that moved by more than 1%, not for one that shuffled a place", async () => {
    const [a, b, c] = paper.slice(0, 3).map((x, i) => ({ ...x, edhrec_rank: 1000 * (i + 1) }));
    await upsertCards(db, cardRows([a, b, c], "2026-12-01T00:00:00.000Z"));
    const w = await countWrites(["cards"]);

    // One place up or down: not worth a row.
    await upsertCards(db, cardRows([{ ...a, edhrec_rank: 1001 }, { ...b, edhrec_rank: 1999 }, c], "2026-12-02T00:00:00.000Z"));
    expect((await w.read()).cards).toBe(0);

    // More than 1%: written. So is a card that gains or loses its rank.
    await upsertCards(db, cardRows([{ ...a, edhrec_rank: 1020 }, b, { ...c, edhrec_rank: undefined }], "2026-12-03T00:00:00.000Z"));
    expect((await w.read()).cards).toBe(2);
    const ranks = await db.select({ id: cards.oracleId, rank: cards.edhrecRank }).from(cards);
    expect(Object.fromEntries(ranks.map((r) => [r.id, r.rank]))).toEqual({ [a.oracle_id!]: 1020, [b.oracle_id!]: 2000, [c.oracle_id!]: null });

    // New rules text: written, and the rank comes along with it.
    await w.reset();
    await upsertCards(db, cardRows([{ ...b, oracle_text: "Changed.", edhrec_rank: 1999 }], "2026-12-04T00:00:00.000Z"));
    expect((await w.read()).cards).toBe(1);
    const [row] = await db.select().from(cards).where(eq(cards.oracleId, b.oracle_id!));
    expect(row.oracleText).toBe("Changed.");
    expect(row.edhrecRank).toBe(1999);
  });

  it("leaves what the download works out from printings alone: a paper card's price and whether it has a paper printing", async () => {
    const [a, b] = paper.slice(0, 2);
    await upsertCards(db, cardRows([a, b], "2026-12-01T00:00:00.000Z"));
    // The finishing pass's answers: a is in paper and its cheapest printing is $0.11; b has no paper printing.
    await db.update(cards).set({ priceUsd: 0.11, paper: true }).where(eq(cards.oracleId, a.oracle_id!));
    await db.update(cards).set({ paper: false }).where(eq(cards.oracleId, b.oracle_id!));
    const w = await countWrites(["cards"]);

    await upsertCards(db, cardRows([{ ...a, prices: { usd: "9.99" } }, { ...b, prices: { usd: "7.77" } }], "2026-12-02T00:00:00.000Z"));
    const rows = Object.fromEntries((await db.select().from(cards)).map((r) => [r.oracleId, r]));
    // a: nothing to write (its price is its printings'). b: only the card object knows its price.
    expect((await w.read()).cards).toBe(1);
    expect(rows[a.oracle_id!].priceUsd).toBe(0.11);
    expect(rows[a.oracle_id!].paper).toBe(true);
    expect(rows[b.oracle_id!].priceUsd).toBe(7.77);
    expect(rows[b.oracle_id!].paper).toBe(false);

    // A real change to a keeps its printings' price too.
    await upsertCards(db, cardRows([{ ...a, oracle_text: "Changed.", prices: { usd: "9.99" } }], "2026-12-03T00:00:00.000Z"));
    const [after] = await db.select().from(cards).where(eq(cards.oracleId, a.oracle_id!));
    expect(after.oracleText).toBe("Changed.");
    expect(after.priceUsd).toBe(0.11);
  });
});

describe("the collection's version during bulk writes", () => {
  const newPrice = (id: string, usd: number) => db.update(printings).set({ priceUsd: usd }).where(eq(printings.id, id));

  beforeEach(async () => {
    await upsertCards(db, cardRows(paper, "2026-12-01T00:00:00.000Z"));
    await upsertPrintings(db, printingRows(paper, "2026-12-01T00:00:00.000Z"));
  });

  it("moves once for a batch of price changes, with two bookkeeping writes instead of one a row", async () => {
    const before = await versionOf(db, COLLECTION_VERSION);
    const w = await countWrites(["meta"]);
    const ids = paper.slice(0, 20).map((c) => c.id);
    const [first, ...rest] = bulkWrite(db, ids.map((id, i) => newPrice(id, 500 + i)));
    await db.batch([first, ...rest]);
    // The hold on, its one mark, the one move, the hold off.
    expect((await w.read()).meta).toBe(4);
    expect(await versionOf(db, COLLECTION_VERSION)).not.toBe(before);
    expect(await db.select().from(meta).where(eq(meta.key, "version:hold"))).toEqual([]);
  });

  it("doesn't move when the batch changed no price", async () => {
    const before = await versionOf(db, COLLECTION_VERSION);
    const same = await db.select({ id: printings.id, usd: printings.priceUsd }).from(printings).limit(5);
    const [first, ...rest] = bulkWrite(db, same.map((p) => db.update(printings).set({ priceUsd: p.usd }).where(eq(printings.id, p.id))));
    await db.batch([first, ...rest]);
    expect(await versionOf(db, COLLECTION_VERSION)).toBe(before);
    expect(await db.select().from(meta).where(eq(meta.key, "version:hold"))).toEqual([]);
  });

  it("still moves by itself for a write outside a bulk batch", async () => {
    const before = await versionOf(db, COLLECTION_VERSION);
    await newPrice(paper[0].id, 901);
    const mid = await versionOf(db, COLLECTION_VERSION);
    expect(mid).not.toBe(before);
    await db.update(cards).set({ priceUsd: 902 }).where(eq(cards.oracleId, paper[0].oracle_id!));
    expect(await versionOf(db, COLLECTION_VERSION)).not.toBe(mid);
  });

  it("a hold left behind stops counting after ten minutes", async () => {
    // Can't happen with all-or-nothing batches; if it ever did, versions must not freeze for good.
    await db.insert(meta).values({ key: "version:hold", value: new Date(Date.now() - 11 * 60_000).toISOString() });
    const before = await versionOf(db, COLLECTION_VERSION);
    await newPrice(paper[0].id, 903);
    expect(await versionOf(db, COLLECTION_VERSION)).not.toBe(before);

    // A fresh one does hold.
    await db.update(meta).set({ value: new Date().toISOString() }).where(eq(meta.key, "version:hold"));
    const held = await versionOf(db, COLLECTION_VERSION);
    await newPrice(paper[0].id, 904);
    expect(await versionOf(db, COLLECTION_VERSION)).toBe(held);
  });
});

describe("a whole card download", () => {
  let dir: string;
  let file: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-writes-"));
    file = path.join(dir, "cards.jsonl");
    fs.writeFileSync(file, paper.map((c) => JSON.stringify(c)).join("\n"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes almost nothing the second time when the data is the same, and only the changed card when one price moves", async () => {
    const files = { oracle_cards: file, default_cards: file };
    await syncCards(db, { files });
    const version = await versionOf(db, COLLECTION_VERSION);
    const w = await countWrites(["cards", "printings"]);

    await syncCards(db, { files });
    expect(await w.read()).toEqual({ cards: 0, printings: 0 });
    expect(await versionOf(db, COLLECTION_VERSION)).toBe(version);

    // One printing's price moves: that printing, and its card (the cheapest printing's price).
    const target = paper.find((c) => c.prices?.usd)!;
    const next = path.join(dir, "next.jsonl");
    fs.writeFileSync(next, paper.map((c) => JSON.stringify(c === target ? { ...c, prices: { ...c.prices, usd: "0.01" } } : c)).join("\n"));
    await w.reset();
    await syncCards(db, { files: { oracle_cards: next, default_cards: next } });
    expect(await w.read()).toEqual({ cards: 1, printings: 1 });
    expect(await versionOf(db, COLLECTION_VERSION)).not.toBe(version);
    const [card] = await db.select().from(cards).where(eq(cards.oracleId, target.oracle_id!));
    expect(card.priceUsd).toBe(0.01);
  });
});
