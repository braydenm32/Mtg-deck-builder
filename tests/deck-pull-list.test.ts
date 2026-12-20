import { describe, expect, it } from "vitest";
import {
  BASICS,
  dropPutBack,
  NO_PLACE,
  pullCount,
  pullGroups,
  pullRows,
  pullSummary,
  readPutBack,
  readTicks,
  savePutBack,
  toggleTick,
  writeTicks,
} from "@/components/deck/pull-list";

/*
 * The deck's pull list (src/components/deck/pull-list.ts): which copies it lists, in what order, how
 * the ticks are counted, and how ticks and the put-back list are kept on the device.
 */

type Slot = Parameters<typeof pullRows>[0]["cards"][number];
const slot = (name: string, o: Partial<Slot> = {}): Slot => ({ oracleId: `o-${name}`, name, quantity: 1, board: "main", state: "placed", basic: false, location: "Box 1", ...o });

function memoryStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

describe("the pull list", () => {
  const deck = {
    commanderSlots: [slot("Greta", { board: "commander", location: "Binder A" })],
    cards: [
      slot("Sol Ring", { location: "Box 10" }),
      slot("Arcane Signet", { location: "Box 2", placedProxy: true }),
      slot("Cultivate", { location: "" }),
      slot("Forest", { basic: true, quantity: 12, location: null }),
      slot("Beast Within", { location: "Box 2" }),
      // Not pulled: copies the deck doesn't hold, and cards off the 99.
      slot("Dockside Extortionist", { state: "not-owned", location: null }),
      slot("Rhystic Study", { state: "other-deck", location: null }),
      slot("Smothering Tithe", { board: "maybe" }),
      slot("Esper Sentinel", { board: "upgrade", state: "free" }),
    ],
  };

  it("lists the copies the deck holds, the commander's too, by box, with basic lands last", () => {
    const rows = pullRows(deck);
    expect(rows.map((r) => r.name).sort()).toEqual(["Arcane Signet", "Beast Within", "Cultivate", "Forest", "Greta", "Sol Ring"]);
    expect(rows.find((r) => r.name === "Arcane Signet")).toMatchObject({ place: "Box 2", proxy: true });
    expect(rows.find((r) => r.name === "Greta")).toMatchObject({ place: "Binder A", commander: true });
    const groups = pullGroups(rows);
    // Places in order (Box 2 before Box 10), then cards with no place, then basic lands.
    expect(groups.map((g) => g.place)).toEqual(["Binder A", "Box 2", "Box 10", NO_PLACE, BASICS]);
    expect(groups[1].rows.map((r) => r.name)).toEqual(["Arcane Signet", "Beast Within"]);
  });

  it("counts cards ticked, a row of basic lands as its count", () => {
    const rows = pullRows(deck);
    expect(pullCount(rows, [])).toEqual({ done: 0, of: 17 });
    expect(pullCount(rows, ["o-Forest", "o-Sol Ring", "o-not-in-the-list"])).toEqual({ done: 13, of: 17 });
    expect(pullSummary("pull", { done: 13, of: 17 })).toBe("13 of 17 pulled");
    expect(pullSummary("back", { done: 17, of: 17 })).toBe("All 17 back");
    expect(toggleTick(toggleTick([], "a"), "b")).toEqual(["a", "b"]);
    expect(toggleTick(["a", "b"], "a")).toEqual(["b"]);
  });

  it("keeps ticks on the device per deck and per list", () => {
    const store = memoryStore();
    writeTicks(store, 7, "pull", ["o-Sol Ring"]);
    writeTicks(store, 8, "pull", ["o-Cultivate"]);
    expect(readTicks(store, 7, "pull")).toEqual(["o-Sol Ring"]);
    expect(readTicks(store, 7, "back")).toEqual([]);
    expect(readTicks(store, 8, "pull")).toEqual(["o-Cultivate"]);
    // Clearing the ticks leaves nothing behind; something unreadable counts as no ticks.
    writeTicks(store, 7, "pull", []);
    expect(store.m.has("tutor-pull-v1:7:pull")).toBe(false);
    store.setItem("tutor-pull-v1:7:back", "not json");
    expect(readTicks(store, 7, "back")).toEqual([]);
  });

  it("keeps the put-back list when the deck is retired, after its copies are let go", () => {
    const store = memoryStore();
    const rows = pullRows(deck);
    writeTicks(store, 7, "pull", ["o-Sol Ring"]);
    savePutBack(store, 7, rows, 1000);
    // The pull ticks are done with; the list to put back is kept as it was.
    expect(readTicks(store, 7, "pull")).toEqual([]);
    expect(readPutBack(store, 7)).toEqual({ savedAt: 1000, rows });
    writeTicks(store, 7, "back", ["o-Greta"]);
    dropPutBack(store, 7);
    expect(readPutBack(store, 7)).toBeNull();
    expect(readTicks(store, 7, "back")).toEqual([]);
  });
});
