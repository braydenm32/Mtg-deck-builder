import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { partnerOptions } from "@/lib/deck/partners";
import { createDeck, getDeck } from "@/lib/deck/store";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { tempDb } from "./helpers";

process.env.EDHREC_ENABLED = "false";

// Real cards (tests/fixtures/deck-cards.json): partners, a Background and its chooser, a Doctor and companion.
const NAMES = [
  "Tymna the Weaver",
  "Thrasios, Triton Hero",
  "Kraum, Ludevic's Opus",
  "Rograkh, Son of Rohgahh",
  "Karlach, Fury of Avernus",
  "Raised by Giants",
  "Clara Oswald",
  "The Fourteenth Doctor",
  "Pir, Imaginative Rascal",
  "Toothy, Imaginary Friend",
  "Wilson, Refined Grizzly",
  "Atraxa, Praetors' Voice",
  "Sol Ring",
];
const RAW = (JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "deck-cards.json"), "utf8")) as ScryfallCard[])
  .filter((c) => NAMES.includes(c.name))
  .map((c) => ({ ...c, games: ["paper"] }) as ScryfallCard);
const byName = (name: string) => RAW.find((c) => c.name === name)!;
const id = (name: string) => byName(name).oracle_id!;

let db: Db;
let cleanup: () => void;
async function own(name: string) {
  const c = byName(name);
  await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 1, source: "manual", addedAt: "2026-01-01T00:00:00Z" });
}
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, RAW);
  for (const n of ["Tymna the Weaver", "Kraum, Ludevic's Opus", "Rograkh, Son of Rohgahh", "Karlach, Fury of Avernus", "Raised by Giants", "Clara Oswald", "Pir, Imaginative Rascal", "Wilson, Refined Grizzly", "Atraxa, Praetors' Voice", "Sol Ring"]) await own(n);
});
afterEach(() => cleanup());

const names = (o: Awaited<ReturnType<typeof partnerOptions>>) => o!.cards.map((c) => c.name).sort();

describe("a second commander for New deck", () => {
  it("offers your other Partner cards for a Partner", async () => {
    const o = await partnerOptions(db, id("Tymna the Weaver"));
    expect(o!.kind).toBe("partner");
    expect(names(o)).toEqual(["Kraum, Ludevic's Opus", "Rograkh, Son of Rohgahh"]);
    // Searching finds ones you don't own too.
    const found = await partnerOptions(db, id("Tymna the Weaver"), "thras");
    expect(found!.cards).toEqual([expect.objectContaining({ name: "Thrasios, Triton Hero", owned: false })]);
  });

  it("offers Backgrounds for a commander that chooses one, and nothing else", async () => {
    for (const chooser of ["Karlach, Fury of Avernus", "Wilson, Refined Grizzly"]) {
      const o = await partnerOptions(db, id(chooser));
      expect(o!.kind).toBe("background");
      expect(names(o)).toEqual(["Raised by Giants"]);
    }
  });

  it("names the one card a 'Partner with' goes with, owned or not", async () => {
    const o = await partnerOptions(db, id("Pir, Imaginative Rascal"));
    expect(o).toMatchObject({ kind: "partner", named: "Toothy, Imaginary Friend" });
    expect(o!.cards).toEqual([expect.objectContaining({ name: "Toothy, Imaginary Friend", owned: false })]);
  });

  it("pairs a Doctor's companion with a Doctor", async () => {
    const o = await partnerOptions(db, id("Clara Oswald"));
    expect(o!.kind).toBe("doctor");
    expect(names(await partnerOptions(db, id("Clara Oswald"), "fourteenth"))).toEqual(["The Fourteenth Doctor"]);
  });

  it("offers none for a commander that can't have a second", async () => {
    expect(await partnerOptions(db, id("Atraxa, Praetors' Voice"))).toEqual({ kind: "none", cards: [] });
  });

  it("makes a deck whose colours are both commanders' together", async () => {
    const deck = await createDeck(db, { commanderOracleId: id("Karlach, Fury of Avernus"), partnerOracleId: id("Raised by Giants") });
    expect(deck.colorIdentity).toBe("RG");
    const v = (await getDeck(db, deck.id))!;
    expect(v.commanders.map((c) => c.name)).toEqual(["Karlach, Fury of Avernus", "Raised by Giants"]);
  });
});
