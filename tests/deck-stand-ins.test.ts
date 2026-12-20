import { describe, expect, it } from "vitest";
import { pickStandIns, type StandInCard } from "@/lib/deck/stand-ins";
import { card } from "./deck-fixtures";

const c = (name: string, otags: string[] | null = null, taggerRoles: string[] | null = null): StandInCard => ({ ...card(name), oracleId: name, otags, taggerRoles });
const names = (m: Map<StandInCard, { card: StandInCard; why: string }>) => [...m].map(([k, v]) => [k.name, v.card.name, v.why]);

/** Tag sizes as Scryfall's oracle_tags download had them on 19 Dec 2026 (roughly). */
const SIZES = new Map([
  ["mass-bounce", 61],
  ["removal", 6768],
  ["bounce", 640],
  ["counterspell", 570],
  ["sacrifice-outlet", 380],
  ["synergy-sacrifice", 900],
]);

describe("stand-ins for missing cards", () => {
  it("prefers a narrow job the two share over the same broad job", () => {
    const rift = c("Cyclonic Rift", ["mass-bounce", "bounce"]);
    const picked = pickStandIns([rift], [c("Lightning Bolt", ["removal"]), c("Evacuation", ["mass-bounce", "bounce"]), c("Aetherize", ["mass-bounce"])], SIZES);
    // Both bounce every creature, as an overloaded Rift does; Aetherize is closer in cost. Bolt only shares "removal".
    // The reason is the job in the app's words, not the tagger's ("mass-bounce").
    expect(names(picked)).toEqual([["Cyclonic Rift", "Aetherize", "board wipes"]]);
  });

  it("falls back to the app's own reading of the job when there are no tags", () => {
    const picked = pickStandIns([c("Beast Within")], [c("Cultivate"), c("Chaos Warp"), c("Grizzly Bears")], new Map());
    expect(names(picked)).toEqual([["Beast Within", "Chaos Warp", "removal"]]);
  });

  it("gives no stand-in to a card whose job can't be told", () => {
    // Doubling Season does no counted job and shares no narrow tag with anything offered.
    expect(pickStandIns([c("Doubling Season")], [c("Grizzly Bears"), c("Sol Ring")], new Map()).size).toBe(0);
  });

  it("never offers a stronger card than the one missing, and uses each of yours once", () => {
    const picked = pickStandIns([c("Cultivate"), c("Kodama's Reach")], [c("Mana Crypt"), c("Arcane Signet"), c("Farseek")], new Map());
    const pairs = names(picked);
    expect(pairs.map((p) => p[1]).sort()).toEqual(["Arcane Signet", "Farseek"]);
    expect(pairs.every((p) => p[2] === "ramp")).toBe(true);
    // Farseek is a land search like the two missing, so it goes to one of them.
    expect(pairs.find((p) => p[1] === "Farseek")).toBeDefined();
  });

  it("uses the tagger's jobs for a card the rules-text reading finds none for", () => {
    const seer = c("Viscera Seer", ["sacrifice-outlet"]);
    const picked = pickStandIns([seer], [c("Grizzly Bears"), c("Blood Artist", ["synergy-sacrifice"])], SIZES);
    // No narrow tag in common (synergy-sacrifice isn't sacrifice-outlet), no job: nothing.
    expect(picked.size).toBe(0);
    // A narrow tag in common names the reason when neither card does a counted job.
    const tagged = pickStandIns([seer], [c("Blood Artist", ["sacrifice-outlet"])], SIZES);
    expect(names(tagged)).toEqual([["Viscera Seer", "Blood Artist", "sacrifice outlet"]]);
    const withJob = pickStandIns([c("Demonic Tutor", null, ["tutor"])], [c("Grizzly Bears"), c("Diabolic Intent")], new Map());
    expect(names(withJob)).toEqual([["Demonic Tutor", "Diabolic Intent", "tutors"]]);
  });
});

describe("stand-ins from your collection", () => {
  it("offers a free copy of yours, with where it is, and not one another deck holds", async () => {
    const { seededDb } = await import("./helpers");
    const { importCollection } = await import("@/lib/collection/import");
    const { addDeckCard, createDeck, placeCopies } = await import("@/lib/deck/store");
    const { deckStandIns } = await import("@/lib/deck/stand-ins");
    const { db, cleanup } = await seededDb();
    try {
      // Fire // Ice is blue as well: no use in a Korvold deck, however well it matches.
      await importCollection(db, { text: "1 Sakura-Tribe Elder\n1 Fire // Ice", online: false });
      await db.$client.execute("UPDATE collection_items SET location = 'Box 3'");
      const korvold = await createDeck(db, { commanderOracleId: "9ae669dd-7e60-4649-b96e-35da28be641a" });
      await addDeckCard(db, korvold.id, "6ad8011d-3471-4369-9d68-b264cc027487"); // Sol Ring, not owned
      await addDeckCard(db, korvold.id, "4457ed35-7c10-48c8-9776-456485fdf070"); // Lightning Bolt, not owned
      const found = await deckStandIns(db, korvold.id);
      expect(found?.map((s) => [s.missing.name, s.use.name, s.why, s.use.place])).toEqual([["Sol Ring", "Sakura-Tribe Elder", "ramp", "Box 3"]]);

      // Another deck that's being built takes the only copy: nothing free to offer.
      const other = await createDeck(db, { commanderOracleId: "9ae669dd-7e60-4649-b96e-35da28be641a", status: "building" });
      await addDeckCard(db, other.id, "e3afc704-220f-498f-9eaa-0821b17dc24c");
      await placeCopies(db, other.id);
      expect(await deckStandIns(db, korvold.id)).toEqual([]);
      expect(await deckStandIns(db, 999)).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});
