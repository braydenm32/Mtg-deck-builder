/**
 * Commander Brackets estimate, from the deck's cards.
 *
 * Rules as of the December 14, 2026 update (https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026),
 * which renamed Brackets 2 to 4, merged the old Brackets 4 (Optimized) and 5 (cEDH) into Bracket 5 (Unlimited),
 * and made Bracket 4 a new middle step:
 *
 * | Bracket          | Game Changers                 | Mass land denial | Extra turns            | Two-card combos |
 * |------------------|-------------------------------|------------------|------------------------|-----------------|
 * | 1 Exhibition     | 0                             | no               | not more than one      | none            |
 * | 2 Battlecruiser  | 0                             | no               | not more than one      | none            |
 * | 3 Clash          | up to 3, none of them fast mana | no             | not more than one      | none            |
 * | 4 High-Power     | up to 6, at most 3 fast mana  | no               | yes                    | yes             |
 * | 5 Unlimited      | any                           | yes              | yes                    | yes             |
 *
 * "Not more than one" extra turn: the rules ask "do you intend to take more than one additional turn?", and
 * Wizards' own rule of thumb is more than one extra-turn card in the deck. Tutors stopped being restricted on
 * October 21, 2025. The Game Changers list comes from Scryfall's `game_changer` flag, so it stays current with
 * each card download; which of them count as fast mana is Wizards' "Permanent Fast Mana" category, listed
 * here (FAST_MANA_GAME_CHANGERS) because Scryfall doesn't mark it.
 *
 * What a card list can't tell: Bracket 1 vs 2 is about theme and intent, and Wizards says intent matters
 * most. So this returns the lowest bracket the cards allow (a floor) with the reasons, and the deck's owner
 * picks the final number.
 *
 * Combos come from Commander Spellbook when the caller passes them (`opts.combos`, see
 * src/lib/spellbook/), else from the built-in list. The bracket rules only restrict two-card combos, so
 * combos of three or more cards, or that need a non-card piece, are listed but don't raise the floor.
 */
import { KNOWN_TWO_CARD_COMBOS, findCombos, isTwoCardCombo, type Combo } from "./combos";
import { frontType, isLand, rulesText } from "./text";
import type { DeckCardInput, DeckEntry } from "./types";

export type Bracket = 1 | 2 | 3 | 4 | 5;

export const BRACKETS: Record<Bracket, { name: string; summary: string; turns: string }> = {
  1: { name: "Exhibition", summary: "Theme and fun over raw power.", turns: "About 9 turns of setup before anyone loses." },
  2: { name: "Battlecruiser", summary: "Long, incremental games with little early pressure.", turns: "About 8 turns of setup before anyone loses." },
  3: { name: "Clash", summary: "More power, consistency and interaction. The first bracket with Game Changers.", turns: "About 7 turns of setup before anyone loses." },
  4: { name: "High-Power", summary: "Explosive, well-tuned decks. Extra turns and combos are allowed.", turns: "About 5 turns of setup before anyone loses." },
  5: { name: "Unlimited", summary: "No restrictions: built to win. Includes cEDH.", turns: "Games can end on any turn." },
};

/** Game Changers allowed per bracket. */
export const GAME_CHANGER_LIMIT: Record<Bracket, number> = { 1: 0, 2: 0, 3: 3, 4: 6, 5: Infinity };

/** Fast-mana Game Changers allowed per bracket (they count toward GAME_CHANGER_LIMIT too). */
export const FAST_MANA_LIMIT: Record<Bracket, number> = { 1: 0, 2: 0, 3: 0, 4: 3, 5: Infinity };

/** Extra-turn cards allowed per bracket: more than one means you intend to take more than one extra turn. */
export const EXTRA_TURN_LIMIT: Record<Bracket, number> = { 1: 1, 2: 1, 3: 1, 4: Infinity, 5: Infinity };

/** Lowest bracket that allows mass land denial. */
export const MASS_LAND_DENIAL_FROM: Bracket = 5;

/**
 * Wizards' "Permanent Fast Mana" Game Changers (December 14, 2026). Scryfall flags Game Changers but not
 * their category, so this list needs updating when Wizards moves a fast-mana card on or off the list.
 */
export const FAST_MANA_GAME_CHANGERS: ReadonlySet<string> = new Set([
  "Ancient Tomb",
  "Chrome Mox",
  "Gaea's Cradle",
  "Gemstone Caverns",
  "Grim Monolith",
  "Lion's Eye Diamond",
  "Mana Vault",
  "Mishra's Workshop",
  "Mox Amber",
  "Mox Diamond",
  "Mox Opal",
  "Serra's Sanctum",
]);

/** A Game Changer in the fast-mana category (Bracket 3 allows none, Bracket 4 up to 3). */
export function isFastManaGameChanger(card: Pick<DeckCardInput, "name" | "gameChanger">): boolean {
  return !!card.gameChanger && FAST_MANA_GAME_CHANGERS.has(card.name);
}

export type BracketReason = {
  /** The lowest bracket this finding allows. */
  floor: Bracket;
  code: "game-changers" | "fast-mana" | "mass-land-denial" | "extra-turns" | "two-card-combo";
  message: string;
  cards: string[];
};

export type FoundCombo = Combo & {
  earliestTurn: number;
  early: boolean;
  /** Counts as a two-card combo under the bracket rules (see `isTwoCardCombo`). */
  twoCard: boolean;
  /** The lowest bracket this combo allows: 4 for a two-card combo, 2 when it isn't one or Spellbook rates it Core or lower. */
  floor: 2 | 4;
};

/** Commander Spellbook's tags mapped to brackets, as its own estimator does (R 4; S, P 3; O, C 2; E 1). */
const TAG_BRACKET: Record<string, number> = { R: 4, S: 3, P: 3, O: 2, C: 2, E: 1, B: 4 };

/**
 * How far a combo pushes the bracket. Since December 2026 Brackets 1 to 3 allow no two-card combos at
 * all, early or late, so a two-card combo means Bracket 4. A Spellbook tag can still lower that, since its
 * editors rate each combo by hand (Biovisionary + Rite of Replication is a two-card win, but slow and
 * clunky enough that Spellbook calls it Core).
 */
function comboFloor(c: Combo, twoCard: boolean): 2 | 4 {
  if (!twoCard) return 2;
  const tag = c.bracketTag ? TAG_BRACKET[c.bracketTag] : undefined;
  return tag !== undefined && tag <= 2 ? 2 : 4;
}

/** A combo the bracket rules hold to Bracket 4 and up: a two-card combo Spellbook doesn't rate Core or lower. */
export function bracketFourCombo(c: Combo): boolean {
  return comboFloor(c, isTwoCardCombo(c)) === 4;
}

/**
 * Two-card combos a deck aimed at Bracket 3 or lower must not complete, as name pairs: the built-in list,
 * EDHREC's popular two-card combos for the commander, and the deck's last Commander Spellbook answer
 * (`cached`, combos complete or one card away from its last list). Pure, so the device can use it too.
 */
export function comboPairs(cached: readonly Combo[], edhrec?: { twoCardCombos?: string[][] }): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  const add = (pair: readonly string[]) => {
    const key = [...pair].map((n) => n.toLowerCase()).sort().join("|");
    if (pair.length !== 2 || seen.has(key)) return;
    seen.add(key);
    out.push([...pair]);
  };
  for (const c of [...KNOWN_TWO_CARD_COMBOS, ...cached]) if (bracketFourCombo(c)) add(c.cards);
  for (const pair of edhrec?.twoCardCombos ?? []) add(pair);
  return out;
}

/** A card name as combos match it: the front face, any case. */
export const comboKey = (name: string) => name.split(" // ")[0].trim().toLowerCase();

/**
 * Cards that would finish one of `pairs` with a card already in `names` (the deck and its commanders):
 * keyed by comboKey of the card that's missing, with the name of the card in the deck it pairs with.
 */
export function comboFinishers(names: Iterable<string>, pairs: readonly (readonly string[])[]): Map<string, string> {
  const have = new Map([...names].map((n) => [comboKey(n), n]));
  const out = new Map<string, string>();
  for (const [a, b] of pairs) {
    if (!a || !b) continue;
    const [ka, kb] = [comboKey(a), comboKey(b)];
    if (have.has(ka) && !have.has(kb) && !out.has(kb)) out.set(kb, have.get(ka)!);
    if (have.has(kb) && !have.has(ka) && !out.has(ka)) out.set(ka, have.get(kb)!);
  }
  return out;
}

export type BracketEstimate = {
  /** The lowest bracket the deck's cards fit. 2 when nothing pushes it up. */
  bracket: Bracket;
  name: string;
  /** True when nothing rules out Bracket 1; whether it *is* Exhibition depends on the deck's intent. */
  couldBeExhibition: boolean;
  reasons: BracketReason[];
  gameChangers: string[];
  massLandDenial: string[];
  extraTurns: string[];
  combos: FoundCombo[];
  /** Plain-language explanation for the deck page. */
  summary: string;
};

/**
 * Mass land denial: destroys, exiles or bounces lands en masse, or locks them down or changes the mana
 * they make (Armageddon, Jokulhaups, Sunder, Winter Orb, Blood Moon, Back to Basics). Single-target
 * land destruction (Strip Mine) doesn't count.
 */
export function isMassLandDenial(card: DeckCardInput): boolean {
  const t = rulesText(card);
  // "Destroy all nonbasic lands. ... its controller may search their library for a basic land card" replaces them.
  if (/\bdestroy all [^.]*lands\b[^]*\bsearch (?:their|his or her) library for (?:a|that many) basic land/.test(t)) return false;
  return (
    /\b(?:destroy|exile) all (?:(?!except)[^.])*\blands\b(?! you control)/.test(t) ||
    /\breturn all (?:nonbasic )?lands to their owners'? hands\b/.test(t) ||
    /\beach (?:player|opponent) sacrifices (?:all|x|three|four|five|six|seven|\d+) lands\b/.test(t) ||
    /\b(?:lands|nonbasic lands|permanents) (?:don't|do not) untap during (?:their controllers'|its controller's)? ?untap steps?\b/.test(t) ||
    /\bplayers can't untap more than (?:one|two) lands?\b/.test(t) ||
    /\bnonbasic lands are (?:mountains|islands|swamps|plains|forests)\b/.test(t) ||
    /\blands (?:your opponents control )?(?:are|become) (?:mountains|islands|swamps|plains|forests)\b(?! in addition)/.test(t) ||
    /\bif a land is tapped for mana, it produces colorless mana\b/.test(t)
  );
}

/** Cards that give extra turns ("Take an extra turn after this one", "takes two extra turns"). */
export function isExtraTurn(card: DeckCardInput): boolean {
  return /\btakes? (?:an|one|two|x|\w+) extra turns?\b/.test(rulesText(card));
}

/**
 * Earliest turn every piece can be in place with one land a turn and no ramp. Permanents can be cast on
 * earlier turns; instants and sorceries must all be cast on the final turn (Demonic Consultation has to
 * resolve alongside Thassa's Oracle); lands cost nothing but need a land drop each.
 */
export function comboTurn(...pieces: DeckCardInput[]): number {
  return comboTurnWith(pieces);
}

/**
 * `comboTurn`, plus the mana the final turn needs when known. Commander Spellbook's "mana needed" is what
 * the combo costs to run once its battlefield pieces are out: casting the pieces from hand, kickers,
 * equip and activation costs (Rite of Replication kicked is 7 more; Helm of the Host's equip is 5).
 */
export function comboTurnWith(pieces: readonly DeckCardInput[], finalTurnMana = 0): number {
  const lands = pieces.filter((c) => isLand(c)).length;
  const spells = pieces.filter((c) => !isLand(c) && /\b(?:Instant|Sorcery)\b/.test(frontType(c)));
  const now = Math.max(finalTurnMana, spells.reduce((n, c) => n + c.cmc, 0));
  const permanents = pieces
    .filter((c) => !isLand(c) && !spells.includes(c))
    .map((c) => c.cmc)
    .sort((a, b) => b - a);
  for (let turn = Math.max(1, lands, now); turn < 60; turn++) {
    // Mana free on each turn 1..turn; the last turn also pays for the instants and sorceries.
    const room = Array.from({ length: turn }, (_, i) => i + 1);
    room[turn - 1] -= now;
    if (fits(permanents, room)) return turn;
  }
  return 60;
}

/** Can these costs be split across turns with this much mana each? Small inputs, so plain backtracking. */
function fits(costs: number[], room: number[], i = 0): boolean {
  if (i === costs.length) return true;
  const tried = new Set<number>();
  for (let t = room.length - 1; t >= 0; t--) {
    if (room[t] < costs[i] || tried.has(room[t])) continue;
    tried.add(room[t]);
    room[t] -= costs[i];
    const ok = fits(costs, room, i + 1);
    room[t] += costs[i];
    if (ok) return true;
  }
  return false;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function estimateBracket(entries: readonly DeckEntry[], opts: { combos?: readonly Combo[] } = {}): BracketEstimate {
  const deck = entries.filter((e) => e.board === "commander" || (e.board ?? "main") === "main" || e.board === "companion");
  const cards = new Map<string, DeckCardInput>();
  for (const e of deck) cards.set(e.card.name, e.card);
  const all = [...cards.values()];
  const reasons: BracketReason[] = [];

  const gameChangers = all.filter((c) => c.gameChanger).map((c) => c.name);
  const gc = gameChangers.length;
  if (gc > GAME_CHANGER_LIMIT[4]) {
    reasons.push({ floor: 5, code: "game-changers", cards: gameChangers, message: `${gc} Game Changers. Bracket 4 allows up to ${GAME_CHANGER_LIMIT[4]}.` });
  } else if (gc > GAME_CHANGER_LIMIT[3]) {
    reasons.push({ floor: 4, code: "game-changers", cards: gameChangers, message: `${gc} Game Changers. Bracket 3 allows up to ${GAME_CHANGER_LIMIT[3]}.` });
  } else if (gc > 0) {
    reasons.push({ floor: 3, code: "game-changers", cards: gameChangers, message: `${plural(gc, "Game Changer")}. Brackets 1 and 2 allow none.` });
  }

  const fastMana = all.filter(isFastManaGameChanger).map((c) => c.name);
  if (fastMana.length > FAST_MANA_LIMIT[4]) {
    reasons.push({ floor: 5, code: "fast-mana", cards: fastMana, message: `${fastMana.length} fast-mana Game Changers. Bracket 4 allows up to ${FAST_MANA_LIMIT[4]}.` });
  } else if (fastMana.length) {
    reasons.push({ floor: 4, code: "fast-mana", cards: fastMana, message: `${plural(fastMana.length, "fast-mana Game Changer")}. Bracket 3 allows none.` });
  }

  const massLandDenial = all.filter(isMassLandDenial).map((c) => c.name);
  if (massLandDenial.length) {
    reasons.push({ floor: MASS_LAND_DENIAL_FROM, code: "mass-land-denial", cards: massLandDenial, message: `Mass land denial (${massLandDenial.join(", ")}) is only for Bracket 5.` });
  }

  const extraTurns = all.filter(isExtraTurn).map((c) => c.name);
  if (extraTurns.length > EXTRA_TURN_LIMIT[3]) {
    reasons.push({ floor: 4, code: "extra-turns", cards: extraTurns, message: `${extraTurns.length} extra-turn cards, so more than one extra turn. Brackets 1 to 3 allow one at most.` });
  }

  const combos: FoundCombo[] = findCombos(cards.keys(), opts.combos ?? KNOWN_TWO_CARD_COMBOS)
    .map((c) => {
      const earliestTurn = comboTurnWith(
        c.cards.map((n) => cards.get(n)!),
        c.manaValueNeeded,
      );
      const early = earliestTurn <= 5;
      const twoCard = isTwoCardCombo(c);
      return { ...c, earliestTurn, early, twoCard, floor: comboFloor(c, twoCard) };
    })
    .sort((a, b) => b.floor - a.floor || Number(b.twoCard) - Number(a.twoCard) || a.earliestTurn - b.earliestTurn);
  const twoCard = combos.filter((c) => c.floor === 4);
  if (twoCard.length) {
    reasons.push({
      floor: 4,
      code: "two-card-combo",
      cards: [...new Set(twoCard.flatMap((c) => c.cards))],
      message: `Two-card combo${twoCard.length === 1 ? "" : "s"}: ${twoCard.map((c) => `${c.cards.join(" + ")} (by turn ${c.earliestTurn})`).join("; ")}. Brackets 1 to 3 allow none.`,
    });
  }

  const floor = Math.max(2, ...reasons.map((r) => r.floor)) as Bracket;
  // Bracket 1 has no two-card combos at all, not even ones Spellbook calls slow.
  const couldBeExhibition = reasons.length === 0 && !combos.some((c) => c.twoCard);
  const info = BRACKETS[floor];
  const bigger = combos.filter((c) => c.relevant !== false && c.cards.length + (c.templates?.length ?? 0) > 2).length;
  const slow = combos.filter((c) => c.twoCard && c.floor === 2).length;
  const biggerNote =
    (bigger
      ? ` It also has ${bigger} combo${bigger === 1 ? "" : "s"} that need${bigger === 1 ? "s" : ""} three or more pieces. The bracket rules don't limit those, but it's worth telling your pod.`
      : "") +
    (slow ? ` ${slow === 1 ? "One two-card combo is" : `${slow} two-card combos are`} slow or clunky enough that Commander Spellbook allows ${slow === 1 ? "it" : "them"} in Bracket 2.` : "");
  const why = reasons
    .filter((r) => r.floor === floor)
    .map((r) => r.message)
    .join(" ");
  const summary =
    (floor === 2
      ? couldBeExhibition
        ? "Bracket 2 (Battlecruiser): no Game Changers, mass land denial, repeat extra turns or known two-card combos. If it's built around a theme for fun rather than power, call it Bracket 1."
        : "Bracket 2 (Battlecruiser): no Game Changers, mass land denial or two-card combos that need a higher bracket."
      : floor === 5
        ? `Bracket 5 (Unlimited). ${why}`
        : `${floor === 4 ? "At least " : ""}Bracket ${floor} (${info.name}). ${why}`) + biggerNote;

  return {
    bracket: floor,
    name: info.name,
    couldBeExhibition,
    reasons: reasons.sort((a, b) => b.floor - a.floor),
    gameChangers,
    massLandDenial,
    extraTurns,
    combos,
    summary,
  };
}
