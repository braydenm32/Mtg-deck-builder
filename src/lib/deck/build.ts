/**
 * The deck suggestion engine. Pure: give it a commander, a theme and a pool of candidate cards
 * (with what you own and what EDHREC says), and it returns a 99-card list.
 *
 * Rules, in order:
 * 1. Cards you lock are always kept.
 * 2. Owned cards first. Fill the role targets (ramp, card draw, removal, wipes) from your
 *    collection, then the rest of the nonland slots with your best-scoring cards, then lands.
 * 3. Only when your collection can't fill a slot or a role does it suggest a card to buy or proxy.
 * 4. With a target bracket, it stays inside that bracket's card rules (see bracket.ts): the Game Changer
 *    limits (fast-mana ones too), no mass land denial below Bracket 5, at most one extra-turn card
 *    below Bracket 4, and no two-card combo (`avoidCombos`, with the commander or between picks)
 *    below Bracket 4: of the two pieces, the one that scores lower is left out.
 *    Cards you lock are kept even when they break the target; the deck page then warns.
 * 5. Separately, it lists upgrades (strong cards you don't own) and contested cards (cards you
 *    own that this deck wants but another deck is using).
 * 6. With a look (full art, borderless, an artist...), cards whose copy is in the look score higher:
 *    a little ("prefer"), a lot ("strong"), or nothing else is used ("only"; basic lands and locked
 *    cards aside). For a card you own the look is your free copy's; for one to buy, the best printing's.
 * 7. Lands (see lands.ts): an owned nonbasic only when it beats a basic for this deck (its colours,
 *    tapped or not, restricted mana, EDHREC play rate); then basics split so each colour's sources,
 *    nonbasics included, follow the colours the spells ask for.
 */

import { FITS, type Strength } from "@/lib/aesthetic/settings";
import { EXTRA_TURN_LIMIT, FAST_MANA_LIMIT, GAME_CHANGER_LIMIT, isExtraTurn, isFastManaGameChanger, isMassLandDenial, MASS_LAND_DENIAL_FROM, type Bracket } from "./bracket";
import { landProfile, landScore, maxNonbasics, maxTapped, NONBASIC_OVER_BASIC, splitBasicsBySources } from "./lands";

export type Role = "land" | "ramp" | "draw" | "removal" | "wipe" | "tutor" | "counter" | "protection" | "recursion";

export type Candidate = {
  oracleId: string;
  name: string;
  typeLine: string;
  oracleText: string;
  manaCost: string | null;
  cmc: number;
  colorIdentity: string;
  edhrecRank: number | null;
  priceUsd: number | null;
  gameChanger?: boolean;
  /** Copies owned and not used by another deck. */
  available: number;
  /** Copies owned in total. */
  owned: number;
  /** Decks already using this card (names), for contested cards. */
  usedIn?: string[];
  /** EDHREC's numbers for the card with this commander; `lift` and `numDecks` when the page has lift. */
  edhrec?: { synergy: number; inclusion: number; lift?: number; numDecks?: number };
  roles: Role[];
  /** 0..1 fit with the deck's theme. */
  theme: number;
  /** "A deck can have any number of cards named ..." */
  anyNumber?: boolean;
  /**
   * How well the card fits the deck's look, 0..1: `have` for the copies you own (your free ones, or
   * all of them when every copy is in another deck), `any` for the best printing there is.
   */
  look?: { have: number; any: number };
};

export type Targets = { lands: number; ramp: number; draw: number; removal: number; wipe: number };

export const DEFAULT_TARGETS: Targets = { lands: 36, ramp: 10, draw: 10, removal: 8, wipe: 3 };
const ROLE_ORDER: (keyof Omit<Targets, "lands">)[] = ["ramp", "draw", "removal", "wipe"];

export type BuildInput = {
  /**
   * `gameChangers`: how many of the commanders are Game Changers (they count toward the limit).
   * `name` joins two commanders with " + "; `manaCost` (both costs together) counts toward colour needs.
   */
  commander: { name: string; colorIdentity: string; gameChangers?: number; manaCost?: string | null };
  themeLabel?: string;
  pool: Candidate[];
  /** Oracle IDs the user locked in (kept as they are). */
  locked?: { oracleId: string; quantity: number; acquire: "buy" | "proxy" | null }[];
  targets?: Partial<Targets>;
  /** Total cards besides the commander(s). 99 normally, 98 with a partner. */
  size?: number;
  /** Suggest unowned cards for gaps (default true). With false the deck may come out short. */
  suggestUnowned?: boolean;
  /** Ignore unowned suggestions priced above this (USD). */
  maxPrice?: number;
  /** Keep the deck's cards inside this Commander bracket's rules (no limit when unset). */
  targetBracket?: Bracket;
  /** Build around a look: its name for reasons ("Full art") and how hard to lean on it. */
  aesthetic?: { label: string; strength: Strength };
  /**
   * Two-card combos (pairs of card names) the deck must not complete when the target bracket is 3 or
   * lower. Names match on the front face, ignoring case.
   */
  avoidCombos?: readonly (readonly string[])[];
};

/** Score added for a card fully in the deck's look. "only" also drops every card not in it. */
export const LOOK_WEIGHT: Record<Strength, number> = { prefer: 1.5, strong: 4, only: 4 };

/** How well the copy this deck would use fits its look: one you own, else the printing you'd buy. */
export function lookFitOf(c: Pick<Candidate, "look" | "owned">): number {
  if (!c.look) return 0;
  return c.owned > 0 ? c.look.have : c.look.any;
}

export type BuiltCard = {
  oracleId: string;
  name: string;
  quantity: number;
  role: Role | "theme" | "other";
  acquire: "buy" | "proxy" | null;
  score: number;
  reason: string;
  locked?: boolean;
};

export type BuildResult = {
  cards: BuiltCard[];
  /** Strong unowned cards that would beat your weakest picks. */
  upgrades: (BuiltCard & { priceUsd: number | null; replaces?: string })[];
  /** Owned cards this deck wants that are in other decks. */
  contested: (BuiltCard & { usedIn: string[] })[];
  counts: { total: number; owned: number; toAcquire: number; lands: number; roles: Record<string, number> };
  warnings: string[];
  /** Spells picked only to fill a slot: no EDHREC play rate of 1% or more with this commander and no theme fit. */
  filler: number;
  /** Cards left out because, with a card already in the deck, they'd make a two-card combo. */
  comboSkips: { name: string; with: string }[];
};

const BASICS: Record<string, string> = { W: "Plains", U: "Island", B: "Swamp", R: "Mountain", G: "Forest" };
const BASIC_NAMES = new Set([...Object.values(BASICS), "Wastes"]);

const isLand = (c: Pick<Candidate, "typeLine">) => /\bLand\b/.test(c.typeLine.split(" // ")[0]);
export const isBasicLand = (name: string) => BASIC_NAMES.has(name) || /^Snow-Covered /.test(name);

/**
 * How specific a card is to this commander, -0.5..1. From EDHREC's lift when the page has it: lift 4
 * (four times likelier in this commander's decks than in other decks of its colours) is 1, lift 2 is
 * 0.5, lift 1 is 0. A card few of the commander's decks play (under 15%, or under 20 decks) counts for
 * less, since a high lift on a handful of decks is mostly chance. Without lift, EDHREC's synergy.
 */
export function edhrecFit(e: NonNullable<Candidate["edhrec"]>): number {
  const clamp = (x: number) => Math.max(-0.5, Math.min(1, x));
  if (e.lift !== undefined && e.lift > 0) {
    const sure = Math.min(1, e.inclusion / 0.15) * Math.min(1, (e.numDecks ?? 20) / 20);
    return clamp(Math.log2(e.lift) / 2) * sure;
  }
  return clamp(e.synergy);
}

const COLOUR_WORD: Record<string, string> = { white: "W", blue: "U", black: "B", red: "R", green: "G" };
const COLOUR_SPELLS = /\b(white|blue|black|red|green) (?:(?:creature|permanent|instant|sorcery|artifact|enchantment) )?spells? you cast\b|\bwhenever you cast an? (white|blue|black|red|green) spell\b/g;

/**
 * A card that only helps spells of a colour the deck can't cast (Emerald Medallion in mono-black,
 * Oketra's Monument without white): colourless, so it passes the identity check, but dead here.
 */
export function offColour(c: Pick<Candidate, "oracleText">, identity: string): boolean {
  for (const m of c.oracleText.toLowerCase().matchAll(COLOUR_SPELLS)) {
    const col = COLOUR_WORD[m[1] ?? m[2]];
    if (col && !identity.includes(col)) return true;
  }
  return false;
}

/**
 * Score a candidate: how specific it is to the commander (EDHREC lift, else synergy) and its play rate,
 * theme fit, overall popularity, minus a high-curve penalty, and well down when it only helps spells of
 * a colour outside `identity` (when given).
 */
export function scoreCandidate(c: Candidate, hasEdhrec: boolean, identity?: string): number {
  let s = 0;
  if (c.edhrec) s += 2.5 * edhrecFit(c.edhrec) + 2 * c.edhrec.inclusion;
  s += (hasEdhrec ? 1.5 : 2.5) * c.theme;
  if (c.edhrecRank) s += Math.max(0, 1 - Math.log10(c.edhrecRank) / 4.5);
  if (c.cmc >= 7) s -= 0.3 * (c.cmc - 6);
  if (identity !== undefined && offColour(c, identity)) s -= 3;
  return Math.round(s * 1000) / 1000;
}

/** A pick that only fills a slot: EDHREC doesn't see it in 1% of this commander's decks and it doesn't fit the theme. */
export const isFiller = (c: Pick<Candidate, "edhrec" | "theme">) => !(c.edhrec && c.edhrec.inclusion >= 0.01) && c.theme <= 0;

function reasonFor(c: Candidate, role: BuiltCard["role"], commander: string, themeLabel?: string, lookLabel?: string): string {
  const parts: string[] = [];
  if (c.edhrec && c.edhrec.inclusion >= 0.01) {
    parts.push(`In ${Math.round(c.edhrec.inclusion * 100)}% of ${commander.split(",")[0]} decks`);
    if (c.edhrec.synergy >= 0.1) parts.push(`synergy +${Math.round(c.edhrec.synergy * 100)}%`);
  }
  if (themeLabel && c.theme >= 0.8) parts.push(`${themeLabel} card`);
  else if (themeLabel && c.theme > 0) parts.push(`fits ${themeLabel}`);
  if (role !== "other" && role !== "theme") parts.push(ROLE_LABEL[role]);
  if (!parts.length && c.edhrecRank) parts.push(`Popular in Commander (EDHREC #${c.edhrecRank.toLocaleString("en-US")})`);
  if (lookLabel && lookFitOf(c) >= FITS) parts.push(lookLabel);
  return parts.join(" · ");
}

export const ROLE_LABEL: Record<Role, string> = {
  land: "Land",
  ramp: "Ramp",
  draw: "Card draw",
  removal: "Removal",
  wipe: "Board wipe",
  tutor: "Tutor",
  counter: "Counterspell",
  protection: "Protection",
  recursion: "Recursion",
};

function primaryRole(c: Candidate): BuiltCard["role"] {
  if (isLand(c)) return "land";
  for (const r of ["ramp", "draw", "removal", "wipe", "tutor", "counter", "protection", "recursion"] as Role[]) {
    if (c.roles.includes(r)) return r;
  }
  return c.theme >= 0.4 ? "theme" : "other";
}

/** Card names as combos are matched: front face, any case. */
const comboKey = (name: string) => name.split(" // ")[0].trim().toLowerCase();

export function buildDeck(input: BuildInput): BuildResult {
  const targets: Targets = { ...DEFAULT_TARGETS, ...input.targets };
  const size = input.size ?? 99;
  const suggestUnowned = input.suggestUnowned ?? true;
  const identity = input.commander.colorIdentity;
  const hasEdhrec = input.pool.some((c) => c.edhrec);
  const warnings: string[] = [];
  const look = input.aesthetic;
  const lookLabel = look?.label;
  const reason = (c: Candidate, role: BuiltCard["role"]) => reasonFor(c, role, input.commander.name, input.themeLabel, lookLabel);
  // With "only", a card out of the look can't be picked (a locked one stays: step 1 doesn't look at this).
  const inLook = (c: Candidate) => !look || look.strength !== "only" || lookFitOf(c) >= FITS;
  const scoreOf = (c: Candidate) => {
    const base = scoreCandidate(c, hasEdhrec, identity);
    return look ? Math.round((base + LOOK_WEIGHT[look.strength] * lookFitOf(c)) * 1000) / 1000 : base;
  };

  const scored = input.pool
    .filter((c) => !isBasicLand(c.name))
    .map((c) => ({ c, score: scoreOf(c) }))
    .sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name));
  const pickable = scored.filter((x) => inLook(x.c));
  const byId = new Map(input.pool.map((c) => [c.oracleId, c]));

  const chosen = new Map<string, BuiltCard>();
  const roleCount: Record<string, number> = {};
  let nonlandCount = 0;
  let landCount = 0;

  // Bracket rules: what the target allows, and how much of it the deck already uses.
  const tb = input.targetBracket;
  const limits = tb ? { gc: GAME_CHANGER_LIMIT[tb], fast: FAST_MANA_LIMIT[tb], extra: EXTRA_TURN_LIMIT[tb], mld: tb >= MASS_LAND_DENIAL_FROM } : undefined;
  const flags = new Map<string, { gc: boolean; fast: boolean; extra: boolean; mld: boolean }>();
  const flagsOf = (c: Candidate) => {
    let f = flags.get(c.oracleId);
    if (!f) flags.set(c.oracleId, (f = { gc: !!c.gameChanger, fast: isFastManaGameChanger(c), extra: isExtraTurn(c), mld: isMassLandDenial(c) }));
    return f;
  };
  const used = { gc: input.commander.gameChangers ?? 0, fast: 0, extra: 0 };
  const skipped = new Set<string>();
  // Two-card combos: below Bracket 4 a card whose partner is already in the deck (or is the commander) stays out.
  const partners = new Map<string, string[]>();
  if (tb && tb <= 3) {
    for (const pair of input.avoidCombos ?? []) {
      if (pair.length !== 2) continue;
      const [a, b] = pair;
      partners.set(comboKey(a), [...(partners.get(comboKey(a)) ?? []), b]);
      partners.set(comboKey(b), [...(partners.get(comboKey(b)) ?? []), a]);
    }
  }
  const present = new Map(input.commander.name.split(" + ").map((n) => [comboKey(n), n]));
  const comboSkips = new Map<string, string>();
  // Only the deck's own picks are reported as left out (not upgrades or contested cards looked at later).
  let picking = true;
  const allowed = (c: Candidate) => {
    if (!limits) return true;
    const f = flagsOf(c);
    const ok = (!f.mld || limits.mld) && (!f.gc || used.gc < limits.gc) && (!f.fast || used.fast < limits.fast) && (!f.extra || used.extra < limits.extra);
    if (!ok) {
      if (picking) skipped.add(c.name);
      return false;
    }
    const partner = partners.get(comboKey(c.name))?.find((p) => present.has(comboKey(p)));
    if (partner) {
      if (picking && !comboSkips.has(c.name)) comboSkips.set(c.name, present.get(comboKey(partner))!);
      return false;
    }
    return true;
  };

  const add = (c: Candidate, score: number, acquire: BuiltCard["acquire"], quantity = 1, locked = false) => {
    if (chosen.has(c.oracleId)) return;
    if (!locked && !allowed(c)) return;
    present.set(comboKey(c.name), c.name);
    if (limits) {
      const f = flagsOf(c);
      if (f.gc) used.gc += 1;
      if (f.fast) used.fast += 1;
      if (f.extra) used.extra += 1;
    }
    const role = primaryRole(c);
    chosen.set(c.oracleId, { oracleId: c.oracleId, name: c.name, quantity, role, acquire, score, reason: reason(c, role), locked });
    for (const r of c.roles) roleCount[r] = (roleCount[r] ?? 0) + 1;
    if (isLand(c)) landCount += quantity;
    else nonlandCount += quantity;
  };

  // 1. Locked cards.
  for (const l of input.locked ?? []) {
    const c = byId.get(l.oracleId);
    if (c) add(c, scoreOf(c), l.acquire, l.quantity, true);
  }

  const nonlandSlots = size - targets.lands;
  const ownedNonland = pickable.filter((x) => x.c.available > 0 && !isLand(x.c));
  const unownedNonland = pickable.filter(
    (x) => x.c.available === 0 && x.c.owned === 0 && !isLand(x.c) && (input.maxPrice === undefined || (x.c.priceUsd ?? 0) <= input.maxPrice),
  );

  // More ramp mostly means fewer threats: past two over its target only theme cards add ramp, until
  // the owned cards run out (step 3's last pass).
  const tooMuchRamp = (c: Candidate) => c.roles.includes("ramp") && c.theme < 0.8 && (roleCount.ramp ?? 0) >= targets.ramp + 2;

  // 2. Role targets from owned cards, then (if still short) suggestions to acquire.
  for (const role of ROLE_ORDER) {
    for (const pass of [ownedNonland, suggestUnowned ? unownedNonland : []]) {
      for (const x of pass) {
        if ((roleCount[role] ?? 0) >= targets[role] || nonlandCount >= nonlandSlots) break;
        if (!x.c.roles.includes(role) || chosen.has(x.c.oracleId) || tooMuchRamp(x.c)) continue;
        // Unowned cards only fill a real gap: don't suggest a weak card just to hit a number.
        if (pass === unownedNonland && x.score < 0.5) continue;
        add(x.c, x.score, pass === ownedNonland ? null : "buy");
      }
    }
    if ((roleCount[role] ?? 0) < targets[role]) {
      warnings.push(`Only ${roleCount[role] ?? 0} ${ROLE_LABEL[role].toLowerCase()} cards (aim for ${targets[role]}).`);
    }
  }

  // 3. The rest of the spells: best owned cards first. A first pass keeps any one role from
  //    crowding out the theme (at most 1.5x its target); a second still keeps ramp in check, and a last
  //    pass uses whatever owned cards remain before anything is suggested to buy.
  const cap = (role: string) => (role in targets && role !== "lands" ? Math.ceil(targets[role as keyof Targets] * 1.5) : Infinity);
  for (const x of ownedNonland) {
    if (nonlandCount >= nonlandSlots) break;
    if (chosen.has(x.c.oracleId)) continue;
    const role = primaryRole(x.c);
    if ((roleCount[role] ?? 0) >= cap(role) || tooMuchRamp(x.c)) continue;
    add(x.c, x.score, null);
  }
  for (const pass of [true, false]) {
    for (const x of ownedNonland) {
      if (nonlandCount >= nonlandSlots) break;
      if (chosen.has(x.c.oracleId) || (pass && tooMuchRamp(x.c))) continue;
      add(x.c, x.score, null);
    }
  }
  if (nonlandCount < nonlandSlots && suggestUnowned) {
    for (const x of unownedNonland) {
      if (nonlandCount >= nonlandSlots) break;
      add(x.c, x.score, "buy");
    }
  }

  // 4. Lands: owned nonbasics that do more for this deck than a basic would (lands.ts), best first;
  //    lands that make none of its colours (utility lands) only a few. Then basics.
  const profiles = new Map<string, ReturnType<typeof landProfile>>();
  const profileOf = (c: Candidate) => {
    let p = profiles.get(c.oracleId);
    if (!p) profiles.set(c.oracleId, (p = landProfile(c, identity)));
    return p;
  };
  const ownedLands = pickable
    .filter((x) => x.c.available > 0 && isLand(x.c))
    .map((x) => ({ ...x, land: landScore(profileOf(x.c), identity, x.c.edhrec?.inclusion ?? 0) }))
    .filter((x) => x.land >= NONBASIC_OVER_BASIC)
    .sort((a, b) => b.land - a.land || b.score - a.score);
  const maxNonbasic = maxNonbasics(identity, targets.lands);
  const makesNone = (c: Candidate) => (identity ? !profileOf(c).makes : !profileOf(c).colourless);
  let utility = 0;
  let tapped = 0;
  for (const x of ownedLands) {
    if (landCount >= maxNonbasic || landCount + nonlandCount >= size) break;
    if (makesNone(x.c) && utility >= (identity.length <= 1 ? 4 : 2)) continue;
    if (profileOf(x.c).tapped && tapped >= maxTapped(identity)) continue;
    const before = chosen.size;
    add(x.c, x.score, null);
    if (chosen.size === before) continue;
    if (makesNone(x.c)) utility += 1;
    if (profileOf(x.c).tapped) tapped += 1;
  }
  const basicsNeeded = size - nonlandCount - landCount;
  const cards = [...chosen.values()];
  if (basicsNeeded > 0) {
    if (!identity) {
      cards.push({ oracleId: "basic:C", name: "Wastes", quantity: basicsNeeded, role: "land", acquire: null, score: 0, reason: "Basic land" });
    } else {
      // Each colour's sources so far (the nonbasics, locked lands too), then basics where the spells need them.
      const have: Record<string, number> = {};
      for (const b of cards) {
        const c = byId.get(b.oracleId);
        if (!c || !isLand(c)) continue;
        for (const col of profileOf(c).makes) have[col] = (have[col] ?? 0) + b.quantity;
      }
      const spells = cards.flatMap((b) => {
        const c = byId.get(b.oracleId);
        return c && !isLand(c) ? Array.from({ length: b.quantity }, () => c) : [];
      });
      const split = splitBasicsBySources(basicsNeeded, identity, spells, have, { commanderCost: input.commander.manaCost, library: size });
      for (const col of identity) {
        if (split[col] > 0) cards.push({ oracleId: `basic:${col}`, name: BASICS[col], quantity: split[col], role: "land", acquire: null, score: 0, reason: "Basic land" });
      }
    }
    landCount += basicsNeeded;
  }

  if (nonlandCount < nonlandSlots) {
    warnings.push(`Your collection only had ${nonlandCount} usable spells for this deck, so it has extra lands. Add more cards or allow suggestions.`);
  }

  picking = false;
  // Upgrades: unowned cards that beat the weakest owned non-locked picks.
  const ownedPicks = cards.filter((b) => !b.acquire && !b.locked && b.role !== "land").sort((a, b) => a.score - b.score);
  const upgrades: BuildResult["upgrades"] = [];
  let i = 0;
  for (const x of unownedNonland) {
    if (upgrades.length >= 25) break;
    if (chosen.has(x.c.oracleId) || !allowed(x.c)) continue;
    const weakest = ownedPicks[i];
    if (weakest && x.score <= weakest.score + 0.25) break;
    const role = primaryRole(x.c);
    upgrades.push({
      oracleId: x.c.oracleId,
      name: x.c.name,
      quantity: 1,
      role,
      acquire: "buy",
      score: x.score,
      reason: reason(x.c, role),
      priceUsd: x.c.priceUsd,
      replaces: weakest?.name,
    });
    i += 1;
  }

  // Contested: owned but all copies used elsewhere, and good enough to have made this deck.
  const cutoff = ownedPicks[0]?.score ?? 0;
  const contested = pickable
    .filter((x) => x.c.owned > 0 && x.c.available === 0 && !chosen.has(x.c.oracleId) && x.score > cutoff && allowed(x.c))
    .slice(0, 25)
    .map((x) => {
      const role = primaryRole(x.c);
      return {
        oracleId: x.c.oracleId,
        name: x.c.name,
        quantity: 1,
        role,
        acquire: null,
        score: x.score,
        reason: reason(x.c, role),
        usedIn: x.c.usedIn ?? [],
      };
    });

  if (tb && skipped.size) {
    const names = [...skipped].sort();
    warnings.push(
      `Left out ${names.length} card${names.length === 1 ? "" : "s"} to stay in Bracket ${tb}: ${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""}.`,
    );
  }
  for (const [name, other] of [...comboSkips].slice(0, 3)) {
    warnings.push(`Left out ${name}: with ${other} it's a two-card combo, which Bracket ${tb} doesn't allow.`);
  }
  if (comboSkips.size > 3) warnings.push(`Left out ${comboSkips.size - 3} more cards that would make a two-card combo.`);

  const total = cards.reduce((n, b) => n + b.quantity, 0);
  const toAcquire = cards.filter((b) => b.acquire).reduce((n, b) => n + b.quantity, 0);
  const filler = cards.filter((b) => b.role !== "land" && !b.locked && isFiller(byId.get(b.oracleId) ?? { theme: 0 })).reduce((n, b) => n + b.quantity, 0);
  return {
    cards,
    upgrades,
    contested,
    counts: { total, owned: total - toAcquire, toAcquire, lands: landCount, roles: roleCount },
    warnings,
    filler,
    comboSkips: [...comboSkips].map(([name, other]) => ({ name, with: other })),
  };
}
