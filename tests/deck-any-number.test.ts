import { describe, expect, it } from "vitest";
import { fillAnyNumber } from "@/lib/deck/any-number";
import { buildDeck, type Candidate } from "@/lib/deck/build";
import { cardRoles } from "@/lib/deck/roles";
import { card } from "./deck-fixtures";

const PLAIN = ["Grizzly Bears", "Jötun Grunt", "Blood Artist", "Zulaport Cutthroat", "Viscera Seer", "Bloodghast"];
const REMOVAL = ["Infernal Grasp", "Go for the Throat", "Dismember", "Diabolic Edict", "Feed the Swarm"];

function pool(rats: number): Candidate[] {
  return [...PLAIN, ...REMOVAL, "Relentless Rats"].map((name, i) => {
    const c = card(name);
    const isRats = name === "Relentless Rats";
    return {
      ...c,
      oracleId: `o-${name}`,
      manaCost: c.manaCost ?? null,
      edhrecRank: null,
      priceUsd: 1,
      available: isRats ? rats : 1,
      owned: isRats ? rats : 1,
      roles: cardRoles(c) as Candidate["roles"],
      theme: isRats ? 1 : 0,
      anyNumber: /any number of cards named/i.test(c.oracleText),
      // Plain cards score from 0.1 up, so the weakest are the first to make room.
      edhrec: { synergy: isRats ? 0.8 : 0.05 * i, inclusion: 0 },
    };
  });
}

const build = (rats: number) =>
  buildDeck({ commander: { name: "Marrow-Gnawer", colorIdentity: "BG" }, themeLabel: "Rats", pool: pool(rats), size: 30, targets: { lands: 18, removal: 5 }, suggestUnowned: false });

describe("cards a deck can run any number of", () => {
  it("the builder alone picks one copy", () => {
    expect(build(5).cards.find((c) => c.name === "Relentless Rats")?.quantity).toBe(1);
  });

  it("put your free copies in when it's the theme, in place of the weakest plain picks", () => {
    const before = build(5);
    const after = fillAnyNumber(before, pool(5));
    const rats = after.cards.find((c) => c.name === "Relentless Rats")!;
    expect(rats.quantity).toBe(5);
    expect(rats.reason).toMatch(/5 copies of yours/);
    // The deck stays the same size and keeps its removal.
    expect(after.counts.total).toBe(before.counts.total);
    expect(REMOVAL.every((n) => after.cards.some((c) => c.name === n))).toBe(true);
    // The four weakest plain cards made room.
    const gone = PLAIN.filter((n) => !after.cards.some((c) => c.name === n));
    expect(gone).toEqual(PLAIN.slice(0, 4));
  });

  it("stops when the plain picks run out, and leaves a card that isn't the theme alone", () => {
    const many = fillAnyNumber(build(40), pool(40));
    expect(many.cards.find((c) => c.name === "Relentless Rats")!.quantity).toBe(1 + PLAIN.length);
    const off = pool(5).map((c) => (c.name === "Relentless Rats" ? { ...c, theme: 0.2 } : c));
    const plain = buildDeck({ commander: { name: "X", colorIdentity: "BG" }, pool: off, size: 30, targets: { lands: 18, removal: 5 }, suggestUnowned: false });
    expect(fillAnyNumber(plain, off)).toBe(plain);
  });
});
