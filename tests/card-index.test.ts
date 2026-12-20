import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { meta } from "@/db/schema";
import { CARD_LIST_FORMAT, cardList, cardListTag } from "@/lib/cards/card-list";
import { createCustomCard } from "@/lib/cards/custom";
import { searchCardNames } from "@/lib/cards/lookup";
import { cardNameRows, cardsVersion, clearCardNameRows, noteCardsChanged } from "@/lib/cards/name-cache";
import { fitsIdentity, matchNames } from "@/lib/cards/name-search";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { parseCardList, searchCardIndex } from "@/lib/offline/card-index";
import { seededDb } from "./helpers";

describe("card list kept on the device", () => {
  let db: Db;
  let cleanup: () => void;
  beforeAll(async () => {
    ({ db, cleanup } = await seededDb());
    clearCardNameRows();
  });
  afterAll(() => cleanup());

  it("finds the same cards as the server's search in a deck's colours and for commanders", async () => {
    const index = parseCardList(JSON.parse(cardList(await cardNameRows(db)).body).cards);
    expect(index.length).toBeGreaterThan(0);
    const queries = ["sol", "kor", "a", "e", "dragon", "of the", "mutav", "lightning", "zzz"];
    for (const q of queries) {
      for (const identity of ["", "W", "UB", "RG", "WUBRG"]) {
        const server = (await searchCardNames(db, q, 20, { identity })).map((c) => c.oracleId);
        expect(searchCardIndex(index, q, { identity }).map((c) => c.oracleId), `${q} in ${identity || "colourless"}`).toEqual(server);
      }
      const commanders = (await searchCardNames(db, q, 20, { commander: true })).map((c) => c.oracleId);
      expect(searchCardIndex(index, q, { commander: true }).map((c) => c.oracleId), `${q} commanders`).toEqual(commanders);
    }
  });

  it("leaves out tokens and the like, and tags the list so an unchanged one isn't sent again", async () => {
    const rows = await cardNameRows(db);
    const list = cardList(rows);
    const parsed = JSON.parse(list.body).cards as unknown[][];
    expect(parsed.length).toBe(rows.filter((r) => !NON_DECK_LAYOUTS.includes(r.layout)).length);
    expect(cardList([...rows]).etag).toBe(list.etag);
    expect(cardList([{ ...rows[0], name: rows[0].name + "!" }, ...rows.slice(1)]).etag).not.toBe(list.etag);
  });

  it("matches names from the start first, then anywhere, within the limit", () => {
    const rows = ["Sol Ring", "Solemn Simulacrum", "Arcane Signet", "Consoling Solace"].map((name) => ({ normName: name.toLowerCase(), name }));
    expect(matchNames(rows, "sol", 10).map((r) => r.name)).toEqual(["Sol Ring", "Solemn Simulacrum", "Consoling Solace"]);
    expect(matchNames(rows, "sol", 1).map((r) => r.name)).toEqual(["Sol Ring"]);
    expect(matchNames(rows, "  ", 10)).toEqual([]);
    expect(fitsIdentity("WU")("U")).toBe(true);
    expect(fitsIdentity("WU")("UB")).toBe(false);
    expect(fitsIdentity("")("")).toBe(true);
    expect(fitsIdentity(undefined)("WUBRG")).toBe(true);
  });
});

describe("the names kept in memory, read again only when the cards change", () => {
  let db: Db;
  let cleanup: () => void;
  beforeAll(async () => {
    ({ db, cleanup } = await seededDb());
  });
  afterAll(() => cleanup());

  it("keeps the names for a minute, then checks one value before reading them again", async () => {
    clearCardNameRows();
    const t0 = 1_000_000;
    const first = await cardNameRows(db, t0);
    expect(first.length).toBeGreaterThan(0);
    // Within the minute: the same list, no reads.
    expect(await cardNameRows(db, t0 + 30_000)).toBe(first);
    // After it, with the cards unchanged: still the same list.
    expect(await cardNameRows(db, t0 + 61_000)).toBe(first);
    // Another server noted a change: this one reads the names again at its next check.
    await db.insert(meta).values({ key: "cards:version", value: "elsewhere" }).onConflictDoUpdate({ target: meta.key, set: { value: "elsewhere" } });
    expect(await cardNameRows(db, t0 + 62_000)).toBe(first);
    const again = await cardNameRows(db, t0 + 125_000);
    expect(again).not.toBe(first);
    expect(again).toEqual(first);
  });

  it("moves the version when cards are added, and the device's list tag with it", async () => {
    const before = await cardsVersion(db);
    const tag = cardListTag(before);
    expect(cardListTag(before)).toBe(tag);
    const made = await createCustomCard(db, { name: "Tester's Delight", typeLine: "Artifact", manaCost: "{1}", oracleText: "" });
    expect("oracleId" in made).toBe(true);
    const after = await cardsVersion(db);
    expect(after).not.toBe(before);
    expect(cardListTag(after)).not.toBe(tag);
    // This server forgot its copy: the new card is in the very next read.
    expect((await cardNameRows(db)).some((r) => r.name === "Tester's Delight")).toBe(true);
    await noteCardsChanged(db);
    expect(await cardsVersion(db)).not.toBe(after);
  });

  it("sends rows in the shape CARD_LIST_FORMAT names (bump it when this changes)", async () => {
    const [row] = JSON.parse(cardList(await cardNameRows(db)).body).cards as unknown[][];
    expect([CARD_LIST_FORMAT, row.map((v) => typeof v)]).toEqual([1, ["string", "string", "string", "string", "number"]]);
  });
});
