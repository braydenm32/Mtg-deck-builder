/**
 * The builder's mana base: which lands to play and how many.
 *
 * - A nonbasic land earns its slot over a basic only by what it does for this deck: the deck colours
 *   it makes (more is better in a deck of two or more colours), less for entering tapped or for mana
 *   that only casts some spells, plus how often this commander's decks play it on EDHREC (utility
 *   lands get in that way). A land that makes none of the deck's colours (a fetch land for colours
 *   the deck doesn't have) is not a mana source here.
 * - Basics are split so each colour's sources, counting what the nonbasics already make, follow the
 *   colours the spells ask for.
 * - The land count starts from Frank Karsten's formula for the built curve, meets EDHREC's typical
 *   count for the commander halfway, and comes down a little for ramp beyond the target.
 *
 * Pure: no database code.
 */
import { producedColors } from "./stats";
import { atLeast, cardsSeen } from "./probability";
import { pipCounts, rulesText } from "./text";
import { COLORS, type Color, type DeckCardInput } from "./types";

export type LandProfile = {
  /** Deck colours it can make, WUBRG order. */
  makes: string;
  /** Makes colourless mana. */
  colourless: boolean;
  /** Always enters tapped (or fetches a land that does). */
  tapped: boolean;
  /** Its coloured mana only casts some spells ("Spend this mana only to cast a creature spell"). */
  restricted: boolean;
  /** Its coloured mana costs mana or the land itself ("{1}, {T}: Add one mana of any color"). */
  paid: boolean;
};

export function landProfile(card: DeckCardInput, identity: string): LandProfile {
  const produced = producedColors(card, identity);
  const t = rulesText(card);
  // "Enters tapped unless you control...", "If you don't, it enters tapped" (shock lands) and "enters
  // tapped if..." only sometimes do; "This land enters tapped. When it enters, sacrifice it unless you
  // pay {1}" always does.
  const conditional = /\benters (?:the battlefield )?tapped (?:unless|if)\b|\bif you don't, (?:it|this \w+) enters (?:the battlefield )?tapped\b/;
  const entersTapped = /\benters (?:the battlefield )?tapped\b/.test(t.replace(new RegExp(conditional.source, "g"), ""));
  const free = /(?:^|\n)\{t\}(?:, pay \d+ life)?: add (?:\{[wubrg]\}|one mana of any (?:one )?colou?r|one mana of any type)/m.test(t);
  return {
    makes: COLORS.filter((c) => produced.has(c)).join(""),
    colourless: produced.has("C"),
    tapped: entersTapped || /\bonto the battlefield tapped\b/.test(t),
    restricted: /\bspend this mana only\b/.test(t),
    paid: !free && /(?:\{\d+\}, \{t\}|\{t\}, sacrifice)[^:\n]*: add (?:\{[wubrg]\}|one mana of any)/.test(t),
  };
}

/** A nonbasic land is played over a basic when its land score is at least this. */
export const NONBASIC_OVER_BASIC = 0.35;

/**
 * How much better than a basic this land is for the deck (a basic is 0). `inclusion` is the share of
 * the commander's decks on EDHREC that play it (0..1).
 */
export function landScore(p: LandProfile, identity: string, inclusion = 0): number {
  // A land EDHREC sees in a third of the commander's decks earns its slot even entering tapped (Bojuka Bog).
  let s = 4 * inclusion;
  const colours = p.makes.length;
  if (identity.length >= 2) s += 0.9 * Math.min(2, Math.max(0, colours - 1));
  // A colourless deck: any land that makes {C} does what a Wastes does.
  if (identity.length ? colours === 0 : !p.colourless) s -= 0.6;
  // A tapped land that makes two of the deck's colours still fixes its mana; one that doesn't is just slow.
  if (p.tapped) s -= identity.length >= 2 && colours >= 2 ? 0.8 : 1;
  if (p.restricted) s -= 1.2;
  if (p.paid) s -= 0.9;
  return Math.round(s * 1000) / 1000;
}

/** Most lands that always enter tapped: a few duals are worth it for the colours, more make the deck slow. */
export const maxTapped = (identity: string) => (identity.length >= 3 ? 6 : identity.length === 2 ? 4 : 2);

/** Most nonbasic lands to play: room is always left for basics that basic-land ramp can find. */
export function maxNonbasics(identity: string, lands: number): number {
  const basicsKept = identity.length === 0 ? 8 : identity.length === 1 ? 10 : identity.length === 2 ? 6 : 3;
  return Math.max(0, lands - basicsKept);
}

/** Coloured pips the spells (and commanders) ask for, per deck colour. Hybrid counts half to each. */
export function colourNeeds(cards: readonly Pick<DeckCardInput, "manaCost">[], identity: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of identity) out[c] = 0;
  for (const card of cards) {
    const p = pipCounts(card.manaCost);
    for (const c of identity) out[c] += p[c as Color];
  }
  return out;
}

/** A colour's demands: how many spells ask for `need` of it by turn `turn` (their mana value). */
type Demand = { need: number; turn: number; count: number };

function demandsOf(spells: readonly Pick<DeckCardInput, "manaCost" | "cmc">[], colour: string): Demand[] {
  const by = new Map<string, Demand>();
  for (const s of spells) {
    const need = Math.min(3, Math.ceil(pipCounts(s.manaCost)[colour as Color] ?? 0));
    if (need < 1) continue;
    const turn = Math.max(1, Math.floor(s.cmc));
    const key = `${need}:${turn}`;
    const d = by.get(key) ?? { need, turn, count: 0 };
    d.count += 1;
    by.set(key, d);
  }
  return [...by.values()];
}

/** Spells of a colour you can expect to cast on time (by the turn their mana value says) with `sources` lands of it. */
function castableOnTime(demands: readonly Demand[], sources: number, library: number): number {
  return demands.reduce((n, d) => n + d.count * atLeast(library, sources, cardsSeen(d.turn, { multiplayer: true }), d.need), 0);
}

/**
 * The chance of having a colour's sources by the turn its mana value says, for its hardest spell (the
 * lowest chance), with `sources` lands of that colour in a library of `library`: the Overview's own
 * measure (analyze.ts asks for more sources below 0.6), for spells asking one or two of the colour.
 */
export function onTimeChance(spells: readonly Pick<DeckCardInput, "manaCost" | "cmc">[], colour: string, sources: number, library = 99): number {
  return hardest(demandsOf(spells, colour), sources, library);
}

/** The hardest of a colour's one- and two-pip spells; three pips of a colour is left to its share. */
const hardest = (demands: readonly Demand[], sources: number, library: number) =>
  Math.min(1, ...demands.filter((d) => d.need <= 2).map((d) => atLeast(library, sources, cardsSeen(d.turn, { multiplayer: true }), d.need)));

/** Below this chance for a colour's hardest spell the Overview asks for more sources (analyze.ts), so the builder doesn't stop there. */
const ON_TIME_FLOOR = 0.6;

/**
 * Split `basics` between the deck's colours, counting the sources the nonbasics already give (`have`).
 * First, while a colour's hardest spell is castable on time in under 60% of games (where the Overview
 * would ask for more), the basic goes to the colour furthest behind. After that each basic goes to the
 * colour where one more source lets the most spells be cast on time, so a colour most of the deck uses
 * gets most basics. When no spell asks for a colour, basics follow the commanders' costs, else split evenly.
 */
export function splitBasicsBySources(
  basics: number,
  identity: string,
  spells: readonly Pick<DeckCardInput, "manaCost" | "cmc">[],
  have: Record<string, number>,
  opts: { commanderCost?: string | null; library?: number } = {},
): Record<string, number> {
  const colours = [...identity];
  const out: Record<string, number> = Object.fromEntries(colours.map((c) => [c, 0]));
  if (!colours.length || basics <= 0) return out;
  const library = opts.library ?? 99;
  const demands = Object.fromEntries(colours.map((c) => [c, demandsOf(spells, c)]));
  const needs = colourNeeds([{ manaCost: opts.commanderCost ?? null }], identity);
  const sources = (c: string) => (have[c] ?? 0) + out[c];
  let left = basics;
  for (; left > 0; left--) {
    let worst: string | undefined;
    let worstChance = ON_TIME_FLOOR;
    for (const c of colours) {
      if (!demands[c].length) continue;
      const p = hardest(demands[c], sources(c), library);
      if (p < worstChance) [worst, worstChance] = [c, p];
    }
    if (!worst) break;
    out[worst] += 1;
  }
  for (; left > 0; left--) {
    let best = colours[0];
    let bestGain = -1;
    for (const c of colours) {
      const s = sources(c);
      // Ties (no spell of either colour): the commander's colours, then the colour with fewest sources.
      const gain = castableOnTime(demands[c], s + 1, library) - castableOnTime(demands[c], s, library) + 1e-6 * needs[c] + 1e-9 / (s + 1);
      if (gain > bestGain) [best, bestGain] = [c, gain];
    }
    out[best] += 1;
  }
  return out;
}

export type LandPlan = {
  /** Lands to build with. */
  lands: number;
  /** Karsten's count for the built curve. */
  curve: number;
  /** EDHREC's average for this commander (the bracket's or theme's page when used). */
  typical?: number;
  /** Ramp cards beyond the target that took a land off. */
  extraRamp: number;
};

/** The builder's land range: below 32 a Commander deck misses land drops; above 40 it floods. */
export const LAND_RANGE = { min: 32, max: 40 } as const;

/**
 * How many lands to build with: halfway between the curve's count and EDHREC's typical count for the
 * commander (when known), less one land for every two ramp cards beyond the ramp target, within
 * LAND_RANGE.
 */
export function planLands(curve: number, opts: { typical?: number; ramp?: number; rampTarget?: number } = {}): LandPlan {
  const typical = opts.typical && opts.typical >= 20 && opts.typical <= 50 ? opts.typical : undefined;
  const extraRamp = Math.max(0, (opts.ramp ?? 0) - (opts.rampTarget ?? Infinity));
  const blended = typical ? (curve + typical) / 2 : curve;
  const lands = Math.min(LAND_RANGE.max, Math.max(LAND_RANGE.min, Math.round(blended - Math.floor(extraRamp / 2))));
  return { lands, curve, ...(typical ? { typical } : {}), extraRamp };
}

/**
 * One line for the deck's build note: "36 lands and 11 ramp cards: your curve suggests 37, typical Vivi
 * decks run 33."
 */
export function landPlanText(plan: LandPlan, commander: string, ramp?: number): string {
  const who = commander.split(",")[0].split(" // ")[0];
  const parts = [`your curve suggests ${plan.curve}`];
  if (plan.typical) parts.push(`typical ${who} decks run ${plan.typical}`);
  const less = plan.extraRamp >= 2 ? `, one less for every two ramp cards over ${(ramp ?? 0) - plan.extraRamp}` : "";
  return `${plan.lands} lands${ramp !== undefined ? ` and ${ramp} ramp card${ramp === 1 ? "" : "s"}` : ""}: ${parts.join(", ")}${less}.`;
}
