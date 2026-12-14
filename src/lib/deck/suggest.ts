import { and, asc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems } from "@/db/schema";
import { identityWithin, normName } from "@/lib/cards/normalize";
import { cardNameRows } from "@/lib/cards/name-cache";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { edhrecEnabled, themeData } from "@/lib/edhrec/client";
import { isBasicLand } from "./build";
import { SUGGESTION_PAGE } from "./suggest-limits";
import { themeLabel, themeParts, themeScore } from "./themes";

export type CommanderSuggestion = {
  oracleId: string;
  name: string;
  colorIdentity: string;
  imageSmall: string | null;
  imageNormal: string | null;
  /** For the card preview: its cost, type and rules text (each face's, for a two-faced card). */
  manaCost: string | null;
  typeLine: string;
  oracleText: string;
  faces: { name: string; manaCost?: string; typeLine?: string; oracleText?: string; imageNormal?: string }[] | null;
  owned: boolean;
  /** Your cards in this commander's colours that fit the theme (any of them, for a mix). */
  fitting: number;
  /** Decks on EDHREC with this commander and theme (summed over a mix's themes). */
  edhrecDecks: number;
  /** How strongly the commander itself plays the theme (0..1; its best theme, for a mix). */
  selfFit: number;
  /** For a mix of themes: how many of them this commander suits (plays it, EDHREC lists it, or 5+ of your cards fit). */
  covers?: number;
  score: number;
  reason: string;
};

/** Only what suggestions read (whole rows with art, faces and prices were megabytes for a big collection). */
const COLUMNS = {
  oracleId: cards.oracleId,
  name: cards.name,
  normName: cards.normName,
  normFrontName: cards.normFrontName,
  typeLine: cards.typeLine,
  oracleText: cards.oracleText,
  keywords: cards.keywords,
  colorIdentity: cards.colorIdentity,
  canBeCommander: cards.canBeCommander,
  edhrecRank: cards.edhrecRank,
  imageSmall: cards.imageSmall,
  imageNormal: cards.imageNormal,
  manaCost: cards.manaCost,
  cardFaces: cards.cardFaces,
};
type CardRow = Pick<typeof cards.$inferSelect, keyof typeof COLUMNS>;

/** What a card needs for the theme checks: its rules and names. */
export type ThemeCardRow = { name: string; normName: string; normFrontName?: string | null; typeLine: string; oracleText: string; keywords?: string[] };

/** EDHREC's page for a theme, as far as suggestions go. */
type TagPage = { commanders: { name: string; numDecks: number }[]; cards: { name: string; synergy: number }[] } | undefined;

/**
 * Theme checks for each of a mix's themes (one entry per theme, in order): whether a card fits it,
 * how strongly a commander plays it itself, and its decks on EDHREC for it. A card fits from its
 * rules text, or when EDHREC plays it far more in the theme than elsewhere (for themes the rules
 * text can't spot, like Combo or Politics; staples every deck plays, like Sol Ring, have low synergy).
 */
export function themeMatcher(themes: string[], tags: TagPage[]) {
  const edhrecCards = themes.map((_, i) => new Set((tags[i]?.cards ?? []).filter((c) => c.synergy >= 0.25).map((c) => normName(c.name))));
  const edhrecDecks = themes.map((_, i) => new Map((tags[i]?.commanders ?? []).map((c) => [normName(c.name), c.numDecks])));
  const cardOf = (c: ThemeCardRow) => ({ name: c.name, typeLine: c.typeLine, oracleText: c.oracleText, keywords: c.keywords });
  return {
    /** Whether a card fits each theme. */
    fits: (c: ThemeCardRow) => themes.map((t, i) => Math.max(themeScore(cardOf(c), t), edhrecCards[i].has(c.normName) ? 0.6 : 0) >= 0.5),
    /** How strongly a commander plays each theme itself, 0..1. */
    self: (c: ThemeCardRow) => themes.map((t) => themeScore(cardOf(c), t)),
    /** The commander's decks on EDHREC for each theme. */
    decks: (c: ThemeCardRow) => edhrecDecks.map((m) => m.get(c.normName) ?? (c.normFrontName ? m.get(c.normFrontName) : undefined) ?? 0),
  };
}

/** EDHREC's page for each theme (cached a week), or nothing for one it can't give. */
export function themeTags(db: Db, themes: string[]): Promise<TagPage[]> {
  return Promise.all(themes.map((t) => (edhrecEnabled() && /^[a-z0-9-]+$/.test(t) ? themeData(db, t).catch(() => undefined) : Promise.resolve(undefined))));
}

/** The most commanders More looks through in the card data, most played first. */
const DEEP_POOL_MAX = 1500;

export type SuggestOptions = {
  /** How many of each list (both default to SUGGESTION_PAGE). */
  limit?: number;
  /** How many owned commanders, when More asks for that list alone. */
  ownedLimit?: number;
  /** How many popular commanders, when More asks for that list alone. */
  popularLimit?: number;
  colors?: string;
  /** Work out only one list (More for that list); the other comes back empty. */
  only?: "owned" | "popular";
};

export type CommanderSuggestions = {
  owned: CommanderSuggestion[];
  popular: CommanderSuggestion[];
  /** Whether asking for a longer list could show more (More on Find a commander). */
  more: { owned: boolean; popular: boolean };
};

/**
 * Commanders for a theme, colours, or both. Commanders you own come first; then popular ones you
 * don't own (to buy or proxy), each with how many of your cards would fit.
 *
 * `theme` can mix up to three themes ("tokens+angels"): a card fits if it fits any of them, and
 * commanders that suit every theme rank first. `colors` (a WUBRG string, "" for colourless) keeps
 * only commanders with exactly that colour identity. Without a theme, owned commanders rank by how
 * many of your cards they can use, and popular ones by EDHREC rank.
 *
 * More on Find a commander asks for one list again, longer (`only`, `ownedLimit`/`popularLimit`);
 * `more` says whether a longer list could hold more. Past the first page, a theme's popular list
 * goes on past EDHREC's ~30 into the most played commanders whose own rules text plays it.
 */
export async function suggestCommanders(db: Db, theme: string | undefined, opts: SuggestOptions = {}): Promise<CommanderSuggestions> {
  const ownedLimit = opts.ownedLimit ?? opts.limit ?? SUGGESTION_PAGE;
  const popularLimit = opts.popularLimit ?? opts.limit ?? SUGGESTION_PAGE;
  const colors = opts.colors;
  const themes = themeParts(theme);
  const mix = themes.length > 1;
  const inColors = (c: Pick<CardRow, "colorIdentity">) => colors === undefined || c.colorIdentity === colors;
  // EDHREC (cached a week) is asked at the same time as the database, not after it.
  const tagsPromise = themeTags(db, themes);
  // Your cards in one query: a subquery rather than every owned id sent as a parameter.
  const owns = await db
    .select({ ...COLUMNS, legalCommander: cards.legalCommander })
    .from(cards)
    .where(inArray(cards.oracleId, db.selectDistinct({ id: collectionItems.oracleId }).from(collectionItems)));
  const ownedIds = owns.map((c) => c.oracleId);
  const ownedCards: CardRow[] = owns.filter((c) => c.legalCommander === "legal");
  const tags = await tagsPromise;
  const match = themeMatcher(themes, tags);
  const fittingCards = ownedCards
    .filter((c) => !isBasicLand(c.name))
    .map((c) => ({ c, fits: themes.length ? match.fits(c) : [] }))
    .filter((x) => !themes.length || x.fits.some(Boolean));

  const describe = (c: CardRow, owned: boolean): CommanderSuggestion => {
    const usable = fittingCards.filter((x) => x.c.oracleId !== c.oracleId && identityWithin(x.c.colorIdentity, c.colorIdentity));
    const fitting = usable.length;
    const fitBy = themes.map((_, i) => usable.filter((x) => x.fits[i]).length);
    const selfBy = match.self(c);
    const decksBy = match.decks(c);
    const selfFit = Math.max(0, ...selfBy);
    const decks = decksBy.reduce((a, b) => a + b, 0);
    const covers = themes.filter((_, i) => selfBy[i] >= 0.5 || decksBy[i] > 0 || fitBy[i] >= 5).length;
    // Without a theme, popularity comes from EDHREC rank (lower is more played).
    const rankBoost = !themes.length && c.edhrecRank ? Math.max(0, 3 - Math.log10(c.edhrecRank)) : 0;
    // One theme: as it always was. A mix: each theme's part averaged, plus a bonus for suiting all of them.
    const score = mix
      ? themes.reduce((sum, _, i) => sum + 3 * selfBy[i] + Math.log2(fitBy[i] + 1) + Math.log10(decksBy[i] + 1), 0) / themes.length + 2 * (covers / themes.length) + 0.5 * Math.log2(fitting + 1)
      : 3 * selfFit + Math.log2(fitting + 1) + (decks ? Math.log10(decks + 1) : 0) + rankBoost;
    const parts: string[] = [];
    if (mix) {
      const listed = themes.filter((_, i) => decksBy[i] > 0);
      if (listed.length) parts.push(`EDHREC decks for ${listed.map(themeLabel).join(" and ")}`);
      const plays = themes.filter((_, i) => selfBy[i] >= 0.8);
      if (plays.length) parts.push(`plays ${plays.map(themeLabel).join(" and ")} itself`);
      parts.push(`${fitting} of your cards fit (${themes.map((t, i) => `${fitBy[i]} ${themeLabel(t)}`).join(", ")})`);
    } else {
      if (decks) parts.push(`${decks.toLocaleString("en-US")} EDHREC decks with this theme`);
      if (selfFit >= 0.8) parts.push("plays the theme itself");
      parts.push(themes.length ? `${fitting} of your cards fit` : `${fitting} of your cards can go in`);
    }
    return {
      oracleId: c.oracleId,
      name: c.name,
      colorIdentity: c.colorIdentity,
      imageSmall: c.imageSmall,
      imageNormal: c.imageNormal,
      manaCost: c.manaCost,
      typeLine: c.typeLine,
      oracleText: c.oracleText,
      faces: c.cardFaces?.length ? c.cardFaces.map((f) => ({ name: f.name, manaCost: f.manaCost, typeLine: f.typeLine, oracleText: f.oracleText, imageNormal: f.imageNormal })) : null,
      owned,
      fitting,
      edhrecDecks: decks,
      selfFit,
      ...(mix ? { covers } : {}),
      score: Math.round(score * 100) / 100,
      reason: parts.join(" · "),
    };
  };

  const ownedAll =
    opts.only === "popular"
      ? []
      : ownedCards
          .filter((c) => c.canBeCommander && inColors(c))
          .map((c) => describe(c, true))
          .filter((s) => !themes.length || s.selfFit > 0 || s.edhrecDecks > 0 || s.fitting >= 10)
          .sort((a, b) => (b.covers ?? 0) - (a.covers ?? 0) || b.score - a.score || a.name.localeCompare(b.name));
  const owned = ownedAll.slice(0, ownedLimit);
  if (opts.only === "owned") return { owned, popular: [], more: { owned: ownedAll.length > owned.length, popular: false } };

  // Popular: EDHREC's commanders for the theme; with colours chosen, topped up from the card data
  // (most played commanders in exactly those colours), since EDHREC's list may have few or none.
  const ownedSet = new Set(ownedIds);
  // For a mix, each theme's top commanders (EDHREC has no page for a mix).
  // More asks past the first page: take more of EDHREC's list (it has about 30 a theme).
  const perTheme = Math.max(mix ? 40 : 30, popularLimit * 2);
  const names = [...new Set(tags.flatMap((tag) => (tag?.commanders ?? []).slice(0, perTheme).map((c) => c.name)))];
  const rows: CardRow[] = names.length
    ? await db
        .select(COLUMNS)
        .from(cards)
        // normName is indexed; cards.name alone made this read every card.
        .where(and(inArray(cards.normName, names.map(normName)), inArray(cards.name, names), notInArray(cards.layout, NON_DECK_LAYOUTS)))
    : [];
  if (colors !== undefined) {
    rows.push(
      ...(await db
        .select(COLUMNS)
        .from(cards)
        .where(
          and(
            eq(cards.canBeCommander, true),
            eq(cards.legalCommander, "legal"),
            eq(cards.colorIdentity, colors),
            isNotNull(cards.edhrecRank),
            notInArray(cards.layout, NON_DECK_LAYOUTS),
          ),
        )
        .orderBy(asc(cards.edhrecRank))
        .limit(themes.length ? 300 : popularLimit * 3)),
    );
  }
  // More, with a theme: past EDHREC's short list, the most played commanders whose own rules text
  // plays the theme. The candidates come from the in-memory card list (no scan of the cards table),
  // and only their rows are read, by id.
  const deep = themes.length > 0 && popularLimit > SUGGESTION_PAGE;
  let deepCapped = false;
  /** Commanders only More's look through the card data found. */
  const deepFound = new Set<string>();
  if (deep) {
    const pool = Math.min(DEEP_POOL_MAX, 200 + popularLimit * 15);
    const have = new Set(rows.map((r) => r.oracleId));
    const candidates = (await cardNameRows(db))
      .filter((c) => c.canBeCommander && c.legalCommander === "legal" && c.edhrecRank !== null && inColors(c) && !NON_DECK_LAYOUTS.includes(c.layout))
      .filter((c) => !ownedSet.has(c.oracleId) && !have.has(c.oracleId));
    const ids = candidates.slice(0, pool).map((c) => c.oracleId);
    deepCapped = candidates.length > ids.length && pool < DEEP_POOL_MAX;
    const chunks = Array.from({ length: Math.ceil(ids.length / 500) }, (_, i) => ids.slice(i * 500, (i + 1) * 500));
    for (const found of await Promise.all(chunks.map((chunk) => db.select(COLUMNS).from(cards).where(inArray(cards.oracleId, chunk))))) {
      for (const c of found) deepFound.add(c.oracleId);
      rows.push(...found);
    }
  }
  const seen = new Set<string>();
  // Ties among popular commanders go to the most played (they used to fall back to A to Z).
  const rankOf = new Map(rows.map((r) => [r.oracleId, r.edhrecRank ?? Infinity]));
  const byRank = (a: CommanderSuggestion, b: CommanderSuggestion) => (rankOf.get(a.oracleId) ?? Infinity) - (rankOf.get(b.oracleId) ?? Infinity);
  const popularAll = rows
    .filter((c) => !seen.has(c.oracleId) && (seen.add(c.oracleId), true))
    .filter((c) => !ownedSet.has(c.oracleId) && c.canBeCommander && inColors(c))
    .map((c) => describe(c, false))
    // With a theme, only commanders that play it (or EDHREC lists for it) are suggested.
    .filter((s) => !themes.length || s.edhrecDecks > 0 || s.selfFit >= 0.5)
    // A mix ranks by how many of its themes a commander suits, then score: deck counts aren't comparable across themes.
    .sort((a, b) => {
      // What More found in the card data comes after the rest (so earlier pages keep their order):
      // the ones that play the theme hardest first, then the most played.
      const deepA = deepFound.has(a.oracleId);
      const deepB = deepFound.has(b.oracleId);
      if (deepA !== deepB) return deepA ? 1 : -1;
      if (deepA) return (mix ? (b.covers ?? 0) - (a.covers ?? 0) : b.edhrecDecks - a.edhrecDecks) || b.selfFit - a.selfFit || byRank(a, b) || a.name.localeCompare(b.name);
      return (mix ? (b.covers ?? 0) - (a.covers ?? 0) || b.score - a.score : b.edhrecDecks - a.edhrecDecks || b.score - a.score) || byRank(a, b) || a.name.localeCompare(b.name);
    });
  const popular = popularAll.slice(0, popularLimit);
  // Whether a longer list could hold more: this one was cut short, EDHREC lists more than were
  // read, the colour list was full, or (with a theme) the card data hasn't been looked through yet.
  const edhrecLeft = tags.some((tag) => (tag?.commanders.length ?? 0) > perTheme);
  const morePopular =
    popularAll.length > popular.length ||
    edhrecLeft ||
    (colors !== undefined && !themes.length && rows.length >= popularLimit * 3) ||
    (themes.length > 0 && (!deep || deepCapped));
  return { owned, popular, more: { owned: ownedAll.length > owned.length, popular: morePopular } };
}
