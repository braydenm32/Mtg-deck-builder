import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { importCollection } from "@/lib/collection/import";
import { sql } from "drizzle-orm";
import { collectionTotals, ownedCard, parseFilters, queryCollection, setName, STACK_PRICE } from "@/lib/collection/query";
import { seededDb } from "./helpers";

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  const text = fs.readFileSync(path.join(__dirname, "fixtures", "csv", "manabox.csv"), "utf8");
  await importCollection(db, { text, online: false });
  await importCollection(db, {
    text: "1 Atraxa, Praetors' Voice\n2 Sakura-Tribe Elder\n1 Lightning Bolt (M10) 146\n1 Korvold, Fae-Cursed King",
    online: false,
  });
});
afterAll(() => cleanup());

const names = async (params: Record<string, string>) =>
  (await queryCollection(db, parseFilters(params))).cards.map((c) => c.name);

describe("queryCollection", () => {
  it("groups stacks by card and totals copies", async () => {
    const r = await queryCollection(db, parseFilters({}));
    expect(r.totals).toMatchObject({ unique: 6, copies: 9 });
    expect(r.cards.find((c) => c.name === "Viscera Seer")).toMatchObject({ quantity: 3, foils: 3 });
  });

  it("filters by name, text and type", async () => {
    expect(await names({ q: "korv" })).toEqual(["Korvold, Fae-Cursed King"]);
    expect(await names({ type: "instant" })).toEqual(["Lightning Bolt"]);
    expect(await names({ commander: "1" })).toEqual(["Atraxa, Praetors' Voice", "Korvold, Fae-Cursed King"]);
  });

  it("filters by colour identity", async () => {
    // Playable in a Golgari (BG) deck: colourless Sol Ring, B Viscera Seer, G Sakura-Tribe Elder.
    expect(await names({ ci: "BG" })).toEqual(["Sakura-Tribe Elder", "Sol Ring", "Viscera Seer"]);
    expect(await names({ ci: "BRG", ciMode: "exact" })).toEqual(["Korvold, Fae-Cursed King"]);
    expect(await names({ ci: "U", ciMode: "includes" })).toEqual(["Atraxa, Praetors' Voice"]);
  });

  it("sorts", async () => {
    expect((await names({ sort: "cmc", dir: "desc" }))[0]).toBe("Korvold, Fae-Cursed King");
    expect((await names({ sort: "quantity" }))[0]).toBe("Viscera Seer");
  });

  it("paginates", async () => {
    const r = await queryCollection(db, { ...parseFilters({ page: "2" }), pageSize: 4 });
    expect(r).toMatchObject({ page: 2, pages: 2 });
    expect(r.cards).toHaveLength(2);
  });

  it("returns a card's stacks", async () => {
    const r = await queryCollection(db, parseFilters({ q: "viscera" }));
    const owned = await ownedCard(db, r.cards[0].oracleId);
    expect(owned?.stacks).toHaveLength(1);
    expect(owned?.stacks[0]).toMatchObject({ set_code: "soc", quantity: 3, finish: "foil", printing_confidence: "guessed" });
  });
});

describe("the Collection page's totals, worked out once", () => {
  // The totals as the page had them before, from two separate passes over the collection.
  async function before(params: Record<string, string>) {
    const f = parseFilters(params);
    const ids = (await queryCollection(db, { ...f, pageSize: 1000 })).cards.map((c) => c.oracleId);
    const [old] = await db.all<{ unique_cards: number; copies: number; value: number | null }>(sql`
      SELECT COUNT(DISTINCT c.oracle_id) AS unique_cards, COALESCE(SUM(ci.quantity), 0) AS copies,
             SUM(CASE WHEN ci.proxy THEN 0 ELSE ci.quantity * (${STACK_PRICE}) END) AS value
      FROM collection_items ci JOIN cards c ON c.oracle_id = ci.oracle_id JOIN printings p ON p.id = ci.printing_id
      WHERE ci.oracle_id IN (${sql.join([...ids, "-"].map((i) => sql`${i}`), sql`, `)})`);
    return { unique: Number(old.unique_cards), copies: Number(old.copies), value: old.value == null ? null : Number(old.value) };
  }

  for (const params of [{}, { q: "korv" }, { ci: "BG" }, { type: "creature" }, { commander: "1" }, { q: "zzz" }, { nohome: "1" }] as Record<string, string>[]) {
    it(`gives the same numbers as before for ${JSON.stringify(params)}`, async () => {
      const f = parseFilters(params);
      const r = await queryCollection(db, { ...f, pageSize: 2 });
      expect(r.totals).toEqual(await before(params));
      // The collection line is collectionTotals for the same view.
      expect(r.summary).toEqual(await collectionTotals(db, f));
      expect(r.pages).toBe(Math.max(1, Math.ceil(r.totals.unique / 2)));
    });
  }

  it("names the chosen set without loading every set", async () => {
    const [{ code, name }] = await db.all<{ code: string; name: string }>(sql`SELECT p.set_code AS code, p.set_name AS name FROM collection_items ci JOIN printings p ON p.id = ci.printing_id LIMIT 1`);
    expect(await setName(db, code)).toBe(name);
    expect(await setName(db, "no-such-set")).toBeUndefined();
  });
});
