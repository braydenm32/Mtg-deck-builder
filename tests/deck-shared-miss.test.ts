import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems, deckCards } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { sharedCards } from "@/lib/deck/allocate";
import { createDeck, placeCopies } from "@/lib/deck/store";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { tempDb } from "./helpers";

process.env.EDHREC_ENABLED = "false";

// Real cards (tests/fixtures/deck-cards.json). Atraxa leads both decks.
const REMOVAL = ["Swords to Plowshares", "Path to Exile", "Infernal Grasp", "Go for the Throat", "Dismember", "Assassin's Trophy", "Generous Gift", "Vindicate", "Anguished Unmaking", "Pongify", "Rapid Hybridization", "Reality Shift"];
const NAMES = ["Atraxa, Praetors' Voice", "Beast Within", "Grizzly Bears", "Cultivate", ...REMOVAL];
const RAW = (JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "deck-cards.json"), "utf8")) as ScryfallCard[])
  .filter((c) => NAMES.includes(c.name))
  .map((c) => ({ ...c, games: ["paper"] }) as ScryfallCard);
const id = (name: string) => RAW.find((c) => c.name === name)!.oracle_id!;

let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, RAW);
  const c = RAW.find((x) => x.name === "Beast Within")!;
  await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 1, source: "manual", addedAt: "2026-01-01T00:00:00Z" });
});
afterEach(() => cleanup());

type Row = { name: string; role: string; score: number; synergy?: number; board?: string };
async function deck(name: string, rows: Row[], status: "building" | "built" = "building") {
  const d = await createDeck(db, { commanderOracleId: id("Atraxa, Praetors' Voice"), name, status });
  await db.insert(deckCards).values(
    rows.map((r) => ({ deckId: d.id, oracleId: id(r.name), board: r.board ?? "main", role: r.role, score: r.score, synergy: r.synergy ?? null, addedBy: "builder", reason: "" })),
  );
  return d;
}

describe("which deck keeps a shared card", () => {
  it("goes to the deck that would miss it more, not only the one with more synergy", async () => {
    // A: Beast Within is one of its 8 removal (its target), and its other picks are weaker.
    const a = await deck("A", [
      { name: "Beast Within", role: "removal", score: 2, synergy: 0.2 },
      ...REMOVAL.slice(0, 7).map((name) => ({ name, role: "removal", score: 1.5 })),
      { name: "Grizzly Bears", role: "other", score: 0.5 },
    ]);
    // B: more synergy with it, but 12 removal already, and its weakest pick nearly as good.
    const b = await deck("B", [
      { name: "Beast Within", role: "removal", score: 2.2, synergy: 0.45, board: "wanted" },
      ...REMOVAL.map((name) => ({ name, role: "removal", score: 2.1 })),
      { name: "Cultivate", role: "ramp", score: 2.1 },
    ]);
    await placeCopies(db, a.id);
    await placeCopies(db, b.id);

    const beast = (await sharedCards(db)).find((s) => s.name === "Beast Within")!;
    // By synergy alone B would have it (that was the old pick).
    expect(beast.decks.find((d) => d.deckName === "B")!.synergy).toBeGreaterThan(beast.decks.find((d) => d.deckName === "A")!.synergy!);
    expect(beast.decks.find((d) => d.recommended)!.deckName).toBe("A");
    expect(beast.decks.map((d) => [d.deckName, d.note])).toEqual([
      ["A", "one of 8 removal, aim for 8"],
      ["B", "easy to replace"],
    ]);
    expect(beast.reason).toBe("A would miss it most (one of 8 removal, aim for 8, +20% synergy), vs B (easy to replace, +45% synergy)");
    // A holds it already, so there's nothing to decide.
    expect(beast.settled).toBe(true);
  });

  it("goes by synergy when both decks would miss it the same", async () => {
    const rows = (synergy: number, board = "main"): Row[] => [{ name: "Beast Within", role: "other", score: 2, synergy, board }, { name: "Grizzly Bears", role: "other", score: 1 }];
    await deck("A", rows(0.1));
    await deck("B", rows(0.4, "wanted"));
    const beast = (await sharedCards(db)).find((s) => s.name === "Beast Within")!;
    expect(beast.decks.find((d) => d.recommended)!.deckName).toBe("B");
  });

  it("lets a Built deck keep the copy it's sleeved up with when it's close", async () => {
    const rows = (board = "main"): Row[] => [{ name: "Beast Within", role: "other", score: 2, synergy: 0.3, board }, { name: "Grizzly Bears", role: "other", score: 1 }];
    const built = await deck("Built", rows(), "built");
    await placeCopies(db, built.id);
    await deck("Building", [{ name: "Beast Within", role: "other", score: 2.3, synergy: 0.3, board: "wanted" }, { name: "Grizzly Bears", role: "other", score: 1 }]);
    const beast = (await sharedCards(db)).find((s) => s.name === "Beast Within")!;
    expect(beast.decks.find((d) => d.recommended)!.deckName).toBe("Built");
    expect(beast.decks.find((d) => d.deckName === "Built")!.note).toBe("sleeved up with it");
  });
});
