import { describe, expect, it } from "vitest";
import { buildDeck, type Candidate } from "@/lib/deck/build";
import { cardRoles } from "@/lib/deck/roles";
import { pairUpgrades, withoutReplace, type PairRow } from "@/lib/deck/upgrade-pairs";
import { card } from "./deck-fixtures";

let n = 0;
/** A deck row (or suggestion) for a real card, as the deck page has it. */
function row(name: string, o: { board?: string; score?: number | null; locked?: boolean } = {}): PairRow {
  n += 1;
  return { ...card(name), id: n, oracleId: `o-${name}`, board: o.board ?? "main", locked: o.locked ?? false, score: o.score === undefined ? 1 : o.score, quantity: 1, acquire: null };
}
const upgrade = (name: string, score: number) => row(name, { board: "upgrade", score });

// A Golgari deck right at its removal and wipe targets (8 and 3), with 10 ramp and two plain creatures.
const REMOVAL = ["Swords to Plowshares", "Path to Exile", "Infernal Grasp", "Go for the Throat", "Dismember", "Beast Within", "Assassin's Trophy", "Generous Gift"];
const WIPES = ["Damnation", "Toxic Deluge", "Austere Command"];
const RAMP = ["Cultivate", "Kodama's Reach", "Farseek", "Nature's Lore", "Three Visits", "Rampant Growth", "Arcane Signet", "Fellwar Stone", "Mind Stone", "Talisman of Dominance"];
const PLAIN = ["Grizzly Bears", "Jötun Grunt"];

function deckRows(scores: Record<string, number> = {}) {
  return [...REMOVAL, ...WIPES, ...RAMP, ...PLAIN].map((name) => row(name, { score: scores[name] ?? 1 }));
}

describe("upgrades pair like for like", () => {
  it("knows the fixture deck's jobs", () => {
    const count = (job: string) => deckRows().filter((r) => cardRoles(r).includes(job as never)).length;
    expect([count("removal"), count("wipe"), count("ramp")]).toEqual([8, 3, 10]);
  });

  it("never pairs a card with another job with the deck's removal or wipes while they're at target", () => {
    // The removal and wipes are the weakest picks, as the builder's role fill leaves them.
    const rows = deckRows(Object.fromEntries([...REMOVAL, ...WIPES].map((x, i) => [x, 0.1 + i / 100])));
    const scales = upgrade("Hardened Scales", 5);
    const pairs = pairUpgrades([...rows, scales]);
    const p = pairs.get(scales.id)!;
    expect(PLAIN).toContain(p.out.name);
    expect(p.why).toBe("your weakest pick");
  });

  it("pairs a removal spell with the weakest removal, and says so", () => {
    const rows = deckRows({ Dismember: 0.2, "Beast Within": 0.4, "Grizzly Bears": 0.1 });
    const vindicate = upgrade("Vindicate", 4);
    const p = pairUpgrades([...rows, vindicate]).get(vindicate.id)!;
    expect(p.out.name).toBe("Dismember");
    expect(p.why).toBe("same job: removal");
  });

  it("takes from a job the deck has more of than it aims for, and leaves a card with no fair pair unpaired", () => {
    // No plain cards: only the ramp (one over its target of 10) is spare.
    const rows = [...REMOVAL, ...WIPES, ...RAMP, "Sol Ring"].map((name) => row(name, { score: name === "Fellwar Stone" ? 0.2 : 1 }));
    const scales = upgrade("Hardened Scales", 5);
    const doubling = upgrade("Doubling Season", 4);
    const pairs = pairUpgrades([...rows, scales, doubling]);
    expect(pairs.get(scales.id)).toMatchObject({ out: { name: "Fellwar Stone" }, why: "you have 11 ramp, aim for 10" });
    // Ramp is now at 10: the second plain upgrade has nothing it can fairly replace.
    expect(pairs.has(doubling.id)).toBe(false);
  });

  it("follows the deck's own targets", () => {
    const rows = deckRows({ "Grizzly Bears": 5, "Jötun Grunt": 5, Dismember: 0.2 });
    const scales = upgrade("Hardened Scales", 3);
    // At the default target of 8 removal there's no fair pair (the plain cards scored higher)...
    expect(pairUpgrades([...rows, scales]).has(scales.id)).toBe(false);
    // ...but a deck that aims for 6 has removal to spare.
    expect(pairUpgrades([...rows, scales], { removal: 6 }).get(scales.id)).toMatchObject({ out: { name: "Dismember" }, why: "you have 8 removal, aim for 6" });
  });

  it("only offers up unlocked builder picks scoring below the suggestion, each once", () => {
    const rows = deckRows({ "Grizzly Bears": 0.1, "Jötun Grunt": 0.2 });
    rows.find((r) => r.name === "Grizzly Bears")!.locked = true;
    const a = upgrade("Hardened Scales", 5);
    const b = upgrade("Doubling Season", 4);
    const c = upgrade("Seedborn Muse", 0.15);
    const pairs = pairUpgrades([...rows, a, b, c]);
    expect(pairs.get(a.id)?.out.name).toBe("Jötun Grunt");
    expect(pairs.has(b.id)).toBe(false);
    expect(pairs.has(c.id)).toBe(false);
  });

  it("fixes what the builder's own pairing gets wrong on real cards", () => {
    // The builder (build.ts) pairs each upgrade with the next weakest pick, whatever its job: here
    // the removal and wipes the role targets pulled in.
    const pool: Candidate[] = [...REMOVAL, ...WIPES, ...PLAIN, "Hardened Scales", "Doubling Season"].map((name) => {
      const c = card(name);
      const unowned = name === "Hardened Scales" || name === "Doubling Season";
      const plain = PLAIN.includes(name);
      return {
        ...c,
        oracleId: `o-${name}`,
        manaCost: c.manaCost ?? null,
        edhrecRank: null,
        priceUsd: 1,
        available: unowned ? 0 : 1,
        owned: unowned ? 0 : 1,
        roles: cardRoles(c) as Candidate["roles"],
        theme: unowned ? 1 : plain ? 0.6 : 0,
      };
    });
    const built = buildDeck({ commander: { name: "Test", colorIdentity: "WBG" }, themeLabel: "Counters", pool, size: 40, targets: { lands: 27, removal: 8, wipe: 3 }, suggestUnowned: false });
    const old = built.upgrades.map((u) => u.replaces);
    expect(old.some((name) => REMOVAL.includes(name!) || WIPES.includes(name!))).toBe(true);

    const rows = built.cards.filter((b) => !b.name.match(/Plains|Swamp|Forest/)).map((b) => row(b.name, { score: b.score }));
    const ups = built.upgrades.map((u) => upgrade(u.name, u.score));
    const pairs = pairUpgrades([...rows, ...ups], { removal: 8, wipe: 3 });
    const paired = ups.map((u) => pairs.get(u.id)?.out.name).filter(Boolean);
    expect(paired.length).toBeGreaterThan(0);
    expect(paired.every((name) => PLAIN.includes(name!))).toBe(true);
  });

  it("drops the 'Would replace' older rebuilds wrote into a reason", () => {
    expect(withoutReplace("In 40% of Bill decks · Would replace Savage Stomp")).toBe("In 40% of Bill decks");
    expect(withoutReplace("Would replace Savage Stomp")).toBe("");
    expect(withoutReplace("Fits +1/+1 Counters")).toBe("Fits +1/+1 Counters");
  });
});
