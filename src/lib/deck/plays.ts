/**
 * "How this deck plays": a short write-up worked out from the deck itself, by rule (no outside
 * service): the plan, how it wins, what to keep in an opening hand, and where it's weak. It reads
 * the same things the Overview already has: the deck's mechanics (src/lib/deck/synergy.ts), its
 * stats, its combos and each card's roles. Pure, so the device draws it too.
 */
import type { Combo } from "./combos";
import { cardRoles } from "./roles";
import type { DeckStats } from "./stats";
import type { DeckMechanic } from "./synergy";
import { frontType, isLand, rulesText } from "./text";
import type { DeckCardInput, DeckEntry } from "./types";

export type HowItPlays = {
  /** What the deck is trying to do, a sentence a line. */
  plan: string[];
  wins: string[];
  keep: string[];
  weak: string[];
};

/** A write-up needs most of a deck to read: fewer cards than this and there's nothing to say yet. */
export const PLAYS_FROM = 60;
const MAX_LINES = 4;
/** How far down a mechanic's list (strongest first) the cards a line names come from. */
const STRONGEST = 12;

type Words = { name: string; plan: string; win?: string; weak?: string };

/** What each built-in mechanic (src/lib/deck/mechanics.ts) means at the table. */
const MECHANIC_WORDS: Record<string, Words> = {
  tokens: {
    name: "tokens",
    plan: "Fill the board with creature tokens, then make them count.",
    win: "Going wide: a board of tokens and one pump effect ends games.",
    weak: "A board wipe undoes most of the work.",
  },
  counters: {
    name: "+1/+1 counters",
    plan: "Put +1/+1 counters on your creatures and keep adding to them.",
    win: "Creatures grown past what the table can block.",
    weak: "Board wipes take the counters with them.",
  },
  sacrifice: {
    name: "sacrifice",
    plan: "Sacrifice your own creatures, and get paid each time one dies.",
    win: "Draining the table a little with every death.",
    weak: "Effects that exile instead of destroy get round it.",
  },
  graveyard: {
    name: "the graveyard",
    plan: "Fill your graveyard and play out of it.",
    win: "Bringing your best cards back again and again.",
    weak: "Graveyard hate (Rest in Peace, Bojuka Bog) switches much of it off.",
  },
  spells: {
    name: "instants and sorceries",
    plan: "Cast lots of instants and sorceries, each one setting off your payoffs.",
    weak: "Counterspells and taxes on spells slow it right down.",
  },
  artifacts: {
    name: "artifacts",
    plan: "Build up a board of artifacts that feed each other.",
    weak: "Mass artifact removal (Vandalblast, Farewell) hits hard.",
  },
  enchantments: {
    name: "enchantments",
    plan: "Stack up enchantments, each one adding to the last.",
    weak: "Mass enchantment removal (Farewell, Back to Nature) hits hard.",
  },
  landfall: {
    name: "landfall",
    plan: "Play extra lands, with every land drop setting something off.",
    weak: "It needs lands in hand, so it stalls when the card draw dries up.",
  },
  lifegain: {
    name: "lifegain",
    plan: "Gain life often, and turn each gain into cards, counters or damage.",
    weak: "Life alone doesn't win. It needs its payoffs on the table.",
  },
  blink: {
    name: "blink",
    plan: "Flicker your creatures to reuse what they do when they enter.",
    weak: "Effects that stop enter triggers (Torpor Orb) shut it down.",
  },
  voltron: {
    name: "Equipment and Auras",
    plan: "Suit up one creature with Equipment and Auras and swing with it.",
    win: "Commander damage: 21 from one commander takes a player out.",
    weak: "Removal on the creature carrying everything sets you right back.",
  },
  draw: { name: "card draw", plan: "Draw extra cards, and get paid for each one." },
  poison: {
    name: "poison",
    plan: "Hand out poison counters.",
    win: "Ten poison counters take a player out, whatever their life total.",
    weak: "The table tends to turn on a poison deck early.",
  },
  superfriends: {
    name: "planeswalkers",
    plan: "Land planeswalkers and keep them safe.",
    win: "Planeswalker ultimates.",
    weak: "Wide boards of attackers pick planeswalkers off.",
  },
  mill: {
    name: "mill",
    plan: "Empty the other libraries.",
    win: "Opponents who can't draw a card lose.",
    weak: "Decks that play from their graveyard are helped by it.",
  },
};

function wordsFor(m: DeckMechanic): Words {
  const known = MECHANIC_WORDS[m.id];
  if (known) return known;
  if (m.id.startsWith("typal:"))
    return { name: m.label, plan: `Fill the board with ${m.label}, where each one makes the others better.`, win: `A board of ${m.label} with their lords out.`, weak: "A board wipe undoes most of the work." };
  return { name: m.label, plan: `Lean on your ${m.label} cards.` };
}

const NUMBER = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const word = (n: number) => NUMBER[n] ?? String(n);
const shortName = (name: string) => name.split(" // ")[0].split(",")[0];
const front = (name: string) => name.split(" // ")[0];
const pct = (p: number) => `${Math.round(p * 100)}%`;

/** "A", "A and B", "A, B and C". */
export function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Most played first (EDHREC's rank), so the names a line picks are the ones you'd know. */
const byRank = (a: DeckCardInput, b: DeckCardInput) => (a.edhrecRank ?? 1e9) - (b.edhrecRank ?? 1e9) || a.name.localeCompare(b.name);

const COLOUR = { W: "White", U: "Blue", B: "Black", R: "Red", G: "Green" } as const;

export function howItPlays(
  entries: readonly DeckEntry[],
  facts: { stats: DeckStats; combos?: readonly Combo[]; mechanics?: readonly DeckMechanic[] },
): HowItPlays | null {
  const { stats } = facts;
  if (stats.totalCards < PLAYS_FROM) return null;
  const commanders = entries.filter((e) => e.board === "commander").map((e) => e.card);
  const main = entries.filter((e) => e.board === "main" || e.board === undefined).map((e) => e.card);
  const spells = main.filter((c) => !isLand(c));
  const leader = commanders[0];
  const leaderName = leader ? shortName(leader.name) : "your commander";
  const commanderNames = new Set(commanders.map((c) => c.name));
  const byName = new Map(main.map((c) => [c.name, c]));
  const mechanics = [...(facts.mechanics ?? [])].sort((a, b) => b.weight - a.weight).slice(0, 2);
  const [top, second] = mechanics;
  const combos = (facts.combos ?? []).filter((c) => c.relevant !== false);

  /** A mechanic's strongest spells in the 99 (its list leads with them), the best known first. */
  const strongest = (m: DeckMechanic) =>
    m.cards
      .filter((n) => !commanderNames.has(n))
      .map((n) => byName.get(n))
      .filter((c): c is DeckCardInput => !!c && !isLand(c))
      .slice(0, STRONGEST)
      .sort(byRank);

  // The plan: what it's built around, what that means at the table, and the cards that do it.
  const plan: string[] = [];
  if (top) {
    const w = wordsFor(top);
    plan.push(`Built around ${w.name}${second ? `, with ${wordsFor(second).name} alongside` : ""}.`);
    plan.push(w.plan);
    if (top.commander && leader) plan.push(`${leaderName} is at the centre of it, so get it out early.`);
    const key = strongest(top).slice(0, 3);
    if (key.length >= 2) plan.push(`Key cards: ${listWords(key.map((c) => front(c.name)))}.`);
  } else {
    plan.push(`No one theme stands out. It plays good cards on curve behind ${leaderName}.`);
  }

  // How it wins: combos first, then the ways the cards themselves point at.
  const wins: string[] = [];
  for (const c of combos.slice(0, 2)) wins.push(`A combo: ${c.cards.map(front).join(" + ")} (${c.result.charAt(0).toLowerCase()}${c.result.slice(1).replace(/\.$/, "")}).`);
  const outright = spells.filter((c) => /\byou win the game\b/.test(rulesText(c))).sort(byRank);
  if (outright.length) wins.push(`Winning outright with ${listWords(outright.slice(0, 2).map((c) => front(c.name)))}.`);
  for (const m of mechanics) {
    const win = wordsFor(m).win;
    if (win) wins.push(win);
  }
  const pump = spells.filter((c) => /\bcreatures you control get \+[\dx]+\/\+[\dx]+/.test(rulesText(c))).sort(byRank);
  if (pump.length) wins.push(`${pump.length === 1 ? "A finisher" : "Finishers"}: ${listWords(pump.slice(0, 3).map((c) => front(c.name)))}.`);
  const drain = spells.filter((c) => /\beach opponent loses\b/.test(rulesText(c)));
  if (drain.length >= 4) wins.push(`Draining the table: ${drain.length} cards make each opponent lose life.`);
  if (wins.length < 2) {
    const big = spells.filter((c) => /\bCreature\b/.test(frontType(c)) && c.cmc >= 6).sort(byRank);
    if (big.length) wins.push(`Its biggest creatures: ${listWords(big.slice(0, 3).map((c) => front(c.name)))}.`);
  }
  if (!wins.length) wins.push("Through combat: build a board and attack where it's open.");

  // The opening hand: lands for this curve, early ramp, an early piece of the plan, the commander's turn.
  const keep: string[] = [];
  const hungry = stats.averageManaValue > 3.5;
  const hands = stats.openingHandLands;
  const chance = (hungry ? [3, 4] : [2, 3, 4]).reduce((n, k) => n + (hands[k] ?? 0), 0);
  keep.push(`${hungry ? "Three or four" : "Two to four"} lands. About ${pct(chance)} of opening hands have that.`);
  const earlyRamp = spells.filter((c) => c.cmc <= 2 && cardRoles(c).includes("ramp")).sort(byRank);
  if (earlyRamp.length) {
    keep.push(
      `Early ramp makes a hand better: ${word(earlyRamp.length)} ${earlyRamp.length === 1 ? "card" : "cards"} at two mana or less (${listWords(earlyRamp.slice(0, 3).map((c) => front(c.name)))}${earlyRamp.length > 3 ? " and more" : ""}).`,
    );
  }
  if (top) {
    const early = strongest(top)
      .filter((c) => c.cmc <= 3)
      .slice(0, 2);
    if (early.length) keep.push(`An early ${early.map((c) => front(c.name)).join(" or ")} gets the plan going.`);
  }
  if (leader) {
    const cost = Math.round(leader.cmc);
    if (cost <= 2) keep.push(`${leaderName} costs only ${word(cost)}, so it's out early every game.`);
    else if (cost <= 10) keep.push(`${leaderName} costs ${word(cost)}: aim to cast it on turn ${word(cost)}${cost >= 4 && earlyRamp.length >= 5 ? ", or a turn sooner with ramp" : ""}.`);
  }

  // Where it's weak: what the plan fears, then the jobs the deck is short on, the curve and the mana.
  const weak: string[] = [];
  for (const m of mechanics) {
    const w = wordsFor(m).weak;
    if (w && !weak.includes(w)) weak.push(w);
  }
  const { removal, wipe, draw, ramp, protection } = stats.roles;
  if (removal < 6) weak.push(`Light on removal (${removal}): one problem card can hold it up.`);
  if (wipe < 2) weak.push(`${wipe === 0 ? "No board wipes" : "Only one board wipe"}: it's hard to come back once someone gets ahead.`);
  if (draw < 8) weak.push(`Card draw is thin (${draw}): it can run out of cards in a long game.`);
  if (ramp < 8) weak.push(`Slow to get going: only ${ramp} ramp ${ramp === 1 ? "card" : "cards"}.`);
  if (top?.commander && leader && protection < 3) weak.push(`It leans on ${leaderName}, with ${protection === 0 ? "nothing" : `only ${word(protection)} ${protection === 1 ? "card" : "cards"}`} to protect it.`);
  if (stats.averageManaValue >= 3.6) weak.push(`A high curve (average cost ${stats.averageManaValue.toFixed(1)}): quick decks can get under it.`);
  const tight = stats.colors.filter((c) => c.hardest && c.hardest.chanceOnCurve < 0.6).sort((a, b) => a.hardest!.chanceOnCurve - b.hardest!.chanceOnCurve)[0];
  if (tight?.hardest) weak.push(`${COLOUR[tight.color]} mana can come late for ${front(tight.hardest.name)}.`);
  if (!weak.length) weak.push("Nothing stands out. Like any deck, a board wipe at the wrong time hurts.");

  return { plan, wins: wins.slice(0, MAX_LINES), keep: keep.slice(0, MAX_LINES), weak: weak.slice(0, MAX_LINES) };
}
