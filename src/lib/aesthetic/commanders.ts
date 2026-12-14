import { eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, printings } from "@/db/schema";
import { cardNameRows, type NameRow } from "@/lib/cards/name-cache";
import { identityWithin } from "@/lib/cards/normalize";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { isBasicLand } from "@/lib/deck/build";
import { themeMatcher, themeTags, type CommanderSuggestion } from "@/lib/deck/suggest";
import { themeLabel, themeParts } from "@/lib/deck/themes";
import { lookFitter, type LookFitter } from "./data";
import { copyLooks } from "./looks";
import { FITS, hasAesthetic, type Aesthetic } from "./settings";

/*
 * Commanders for a look: the deck starts from how it should look (a vibe, what the art shows, full
 * art, an artist) instead of a theme. A commander suits the look when its own art is in it (it's
 * the card everyone sees), and more so the more of your cards in its colours are in the look.
 *
 * With a theme as well (Find a commander, Brayden 2026-12-14: "theme AS WELL AS vibe"), a commander
 * has to suit both: the theme as Find a commander would suggest it, and the look as here.
 *
 * Reads: your copies with their printings (one query, as the Look tab does), the commander list
 * from the in-memory card names, and, for printing looks or a theme, each commander's looks and
 * rules text (by ID, kept in memory with the card names). With a theme, your cards' rules text
 * (one query, as Find a commander does) and EDHREC's theme page (cached a week). Then the shown
 * commanders' rows and printings, by ID. Never a whole table.
 */

const fmt = (n: number) => n.toLocaleString("en-US");

const chunks = <T,>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export type LookCommander = CommanderSuggestion & {
  /** How well the commander's own art fits the look, 0..1 (its best printing; your copy's when that fits better). */
  artFit: number;
  /** Your copy of the commander is in the look. */
  copyFits: boolean;
};

export type LookCommanders = {
  owned: LookCommander[];
  others: LookCommander[];
  /** More beyond `limit` in each list. */
  moreOwned: boolean;
  moreOthers: boolean;
  /** Different cards you own that are in the look (basic lands aside). */
  ownedInLook: number;
};

/** What the look and theme checks read about every commander beyond the in-memory card names. */
type CommanderInfo = { looks: string[]; oracleText: string; keywords: string[]; normFrontName: string | null };

/** Every commander's printing looks and rules text, by oracle ID: read by ID, kept as long as the card names are (refreshed with them). */
const infoCache = new WeakMap<NameRow[], Promise<Map<string, CommanderInfo>>>();

function commanderInfo(db: Db, names: NameRow[]): Promise<Map<string, CommanderInfo>> {
  const hit = infoCache.get(names);
  if (hit) return hit;
  const info = (async () => {
    const out = new Map<string, CommanderInfo>();
    for (const part of chunks(names.filter(isCommander).map((c) => c.oracleId), 400)) {
      const rows = await db
        .select({ oracleId: cards.oracleId, looks: cards.looks, oracleText: cards.oracleText, keywords: cards.keywords, normFrontName: cards.normFrontName })
        .from(cards)
        .where(inArray(cards.oracleId, part));
      for (const r of rows) out.set(r.oracleId, { looks: r.looks ?? [], oracleText: r.oracleText, keywords: r.keywords ?? [], normFrontName: r.normFrontName });
    }
    return out;
  })();
  info.catch(() => infoCache.delete(names));
  infoCache.set(names, info);
  return info;
}

const isCommander = (c: NameRow) => c.canBeCommander && c.legalCommander === "legal" && !NON_DECK_LAYOUTS.includes(c.layout);

/**
 * Commanders for a look, best first: ones you own, then others you'd buy or proxy. `colors` (WUBRG,
 * "" for colourless) keeps only that exact colour identity. Each list holds up to `limit`.
 *
 * `theme` (one, or a mix like "tokens+angels") keeps only commanders that suit it as well, as Find a
 * commander would suggest them: yours that play it, EDHREC lists for it, or have 10+ of your cards
 * for it; others that play it or EDHREC lists for it. For a mix, ones that suit every theme come first.
 */
export async function commandersForLook(db: Db, aesthetic: Aesthetic, opts: { colors?: string; limit?: number; theme?: string } = {}): Promise<LookCommanders> {
  const limit = opts.limit ?? 12;
  const empty: LookCommanders = { owned: [], others: [], moreOwned: false, moreOthers: false, ownedInLook: 0 };
  if (!hasAesthetic(aesthetic)) return empty;
  const themes = themeParts(opts.theme);
  const mix = themes.length > 1;
  // EDHREC and your cards' rules text, for the theme, at the same time as the rest.
  const themeSide = themes.length
    ? Promise.all([
        themeTags(db, themes),
        db
          .select({ oracleId: cards.oracleId, name: cards.name, normName: cards.normName, typeLine: cards.typeLine, oracleText: cards.oracleText, keywords: cards.keywords })
          .from(cards)
          .where(inArray(cards.oracleId, db.selectDistinct({ id: collectionItems.oracleId }).from(collectionItems))),
      ])
    : undefined;
  const [fitter, names, copies] = await Promise.all([
    lookFitter(db, aesthetic, []),
    cardNameRows(db),
    db
      .select({ oracleId: collectionItems.oracleId, printingId: collectionItems.printingId, finish: collectionItems.finish, looks: printings.looks, illustrationId: printings.illustrationId })
      .from(collectionItems)
      .innerJoin(printings, eq(printings.id, collectionItems.printingId)),
  ]);
  if (!fitter) return empty;

  // Your best copy of each card, as far as the look goes.
  const bestCopy = new Map<string, { fit: number; printingId: string }>();
  for (const c of copies) {
    const fit = fitter.printing({ looks: copyLooks(c.looks ?? [], c.finish), illustrationId: c.illustrationId });
    const had = bestCopy.get(c.oracleId);
    if (!had || fit > had.fit) bestCopy.set(c.oracleId, { fit, printingId: c.printingId });
  }
  const byId = new Map(names.map((n) => [n.oracleId, n]));

  // Your cards in the look, counted by colour identity (at most 32), so each commander adds up the ones it can play.
  const inLook = new Map<string, number>();
  let ownedInLook = 0;
  for (const [id, b] of bestCopy) {
    const c = byId.get(id);
    if (!c || b.fit < FITS || isBasicLand(c.name) || c.legalCommander !== "legal") continue;
    ownedInLook += 1;
    inLook.set(c.colorIdentity, (inLook.get(c.colorIdentity) ?? 0) + 1);
  }
  const usable = (c: NameRow) => {
    let n = 0;
    for (const [identity, count] of inLook) if (identityWithin(identity, c.colorIdentity)) n += count;
    // The commander itself doesn't count as one of its 99.
    const own = bestCopy.get(c.oracleId);
    return own && own.fit >= FITS && !isBasicLand(c.name) ? n - 1 : n;
  };

  const commanders = names.filter((c) => isCommander(c) && (opts.colors === undefined || c.colorIdentity === opts.colors));
  // Printing looks need each commander's looks (unless art tags already check every printing); a theme, its rules text.
  const info = (aesthetic.looks?.length && !aesthetic.tags?.length) || themes.length ? await commanderInfo(db, names) : undefined;
  const looks = aesthetic.looks?.length && !aesthetic.tags?.length ? info : undefined;

  // The theme: your cards that fit it (each with whether it's in the look too), and how each commander suits it.
  const theme = themeSide && (await themeSide);
  const match = theme ? themeMatcher(themes, theme[0]) : undefined;
  const forTheme = match
    ? theme![1]
        .filter((c) => byId.get(c.oracleId)?.legalCommander === "legal" && !isBasicLand(c.name))
        .map((c) => ({ id: c.oracleId, identity: byId.get(c.oracleId)!.colorIdentity, fits: match.fits(c), inLook: (bestCopy.get(c.oracleId)?.fit ?? 0) >= FITS }))
        .filter((x) => x.fits.some(Boolean))
    : [];
  const themeOf = (c: NameRow, owned: boolean) => {
    if (!match) return undefined;
    const i = info?.get(c.oracleId);
    const row = { name: c.name, normName: c.normName, normFrontName: i?.normFrontName, typeLine: c.typeLine, oracleText: i?.oracleText ?? "", keywords: i?.keywords ?? [] };
    const usable = forTheme.filter((x) => x.id !== c.oracleId && identityWithin(x.identity, c.colorIdentity));
    const fitBy = themes.map((_, t) => usable.filter((x) => x.fits[t]).length);
    const selfBy = match.self(row);
    const decksBy = match.decks(row);
    const selfFit = Math.max(0, ...selfBy);
    const decks = decksBy.reduce((a, b) => a + b, 0);
    const fitting = usable.length;
    const covers = themes.filter((_, t) => selfBy[t] >= 0.5 || decksBy[t] > 0 || fitBy[t] >= 5).length;
    // The same bar as Find a commander's lists.
    const suits = owned ? selfFit > 0 || decks > 0 || fitting >= 10 : decks > 0 || selfFit >= 0.5;
    const score = mix
      ? themes.reduce((sum, _, t) => sum + 3 * selfBy[t] + Math.log2(fitBy[t] + 1) + Math.log10(decksBy[t] + 1), 0) / themes.length + 2 * (covers / themes.length)
      : 3 * selfFit + Math.log2(fitting + 1) + Math.log10(decks + 1);
    return { selfBy, selfFit, decksBy, decks, fitting, fitBy, covers, suits, score, both: usable.filter((x) => x.inLook).length };
  };

  const ranked = commanders.map((c) => {
    const cardFit = fitter.card({ oracleId: c.oracleId, looks: looks?.get(c.oracleId)?.looks ?? [] });
    const own = bestCopy.get(c.oracleId);
    const artFit = Math.max(cardFit, own?.fit ?? 0);
    const fitting = Math.max(0, usable(c));
    // The commander's art leads (it's the face of the deck), then your cards in the look; popularity breaks ties.
    const popular = c.edhrecRank ? 0.5 * Math.max(0, 3 - Math.log10(c.edhrecRank)) : 0;
    // Weighted so the art outweighs a wider colour identity's extra cards (five colours can always play more of yours).
    // With a vibe, many commanders fit fully, so how strongly their art has it counts too.
    const vibe = artFit >= FITS ? Math.max(0, fitter.vibeStrength(c.oracleId)) : 0;
    const t = themeOf(c, !!own);
    // With a theme, it and the look weigh about the same, and your cards that fit both count most.
    const score = t ? t.score + 4 * artFit + vibe + Math.log2(t.both + 1) + popular : 8 * artFit + 2 * vibe + Math.log2(fitting + 1) + popular;
    return { c, owned: !!own, copyFits: !!own && own.fit >= FITS, artFit, fitting, score, theme: t };
  });
  // A mix: commanders that suit more of its themes first.
  const order = (a: (typeof ranked)[number], b: (typeof ranked)[number]) => (b.theme?.covers ?? 0) - (a.theme?.covers ?? 0) || b.score - a.score || a.c.name.localeCompare(b.c.name);
  // Yours: its art fits, or plenty of your cards in its colours do. Others: only ones whose art is in the look.
  // With a theme, each has to suit it too.
  const suitsTheme = (r: (typeof ranked)[number]) => !r.theme || r.theme.suits;
  const ownedAll = ranked.filter((r) => r.owned && (r.artFit >= FITS || r.fitting >= 5) && suitsTheme(r)).sort(order);
  const othersAll = ranked.filter((r) => !r.owned && r.artFit >= FITS && suitsTheme(r)).sort(order);
  const shown = [...ownedAll.slice(0, limit), ...othersAll.slice(0, limit)];

  const details = await describe(db, fitter, shown.map((r) => ({ oracleId: r.c.oracleId, copy: bestCopy.get(r.c.oracleId) })));
  const out = (r: (typeof ranked)[number]): LookCommander | undefined => {
    const d = details.get(r.c.oracleId);
    if (!d) return undefined;
    const parts: string[] = [];
    const what = d.matched.length ? ` (${d.matched.join(", ")})` : "";
    if (r.copyFits) parts.push(`Your copy fits${what}`);
    else if (r.artFit >= FITS) parts.push(`${r.owned ? "A printing of it fits" : "Its art fits"}${what}`);
    else parts.push("Its own art doesn’t fit");
    const t = r.theme;
    if (!t) parts.push(`${r.fitting.toLocaleString("en-US")} of your cards in its colours fit`);
    else if (mix) {
      const listed = themes.filter((_, i) => t.decksBy[i] > 0);
      if (listed.length) parts.push(`EDHREC decks for ${listed.map(themeLabel).join(" and ")}`);
      const plays = themes.filter((_, i) => t.selfBy[i] >= 0.8);
      if (plays.length) parts.push(`plays ${plays.map(themeLabel).join(" and ")} itself`);
      parts.push(`${fmt(t.fitting)} of your cards fit (${themes.map((x, i) => `${fmt(t.fitBy[i])} ${themeLabel(x)}`).join(", ")}), ${fmt(t.both)} in the look too`);
    } else {
      if (t.decks) parts.push(`${fmt(t.decks)} EDHREC decks with this theme`);
      if (t.selfFit >= 0.8) parts.push("plays the theme itself");
      parts.push(`${fmt(t.fitting)} of your cards fit the theme, ${fmt(t.both)} in the look too`);
    }
    return {
      ...d.card,
      owned: r.owned,
      fitting: t ? t.fitting : r.fitting,
      edhrecDecks: t?.decks ?? 0,
      selfFit: t ? t.selfFit : r.artFit,
      ...(t && mix ? { covers: t.covers } : {}),
      artFit: r.artFit,
      copyFits: r.copyFits,
      score: Math.round(r.score * 100) / 100,
      reason: parts.join(" · "),
    };
  };
  const keep = (list: (LookCommander | undefined)[]) => list.filter((x): x is LookCommander => !!x);
  return {
    owned: keep(ownedAll.slice(0, limit).map(out)),
    others: keep(othersAll.slice(0, limit).map(out)),
    moreOwned: ownedAll.length > limit,
    moreOthers: othersAll.length > limit,
    ownedInLook,
  };
}

type Shown = { card: Omit<CommanderSuggestion, "owned" | "fitting" | "edhrecDecks" | "selfFit" | "score" | "reason">; matched: string[] };

/**
 * The shown commanders' rows for their rows and preview, with the picture of the printing in the
 * look: your copy when it fits, else its best printing (English first), else its usual picture.
 */
async function describe(db: Db, fitter: LookFitter, list: { oracleId: string; copy?: { fit: number; printingId: string } }[]): Promise<Map<string, Shown>> {
  const ids = list.map((l) => l.oracleId);
  if (!ids.length) return new Map();
  const [rows, prints] = await Promise.all([
    db
      .select({
        oracleId: cards.oracleId,
        name: cards.name,
        colorIdentity: cards.colorIdentity,
        imageSmall: cards.imageSmall,
        imageNormal: cards.imageNormal,
        manaCost: cards.manaCost,
        typeLine: cards.typeLine,
        oracleText: cards.oracleText,
        cardFaces: cards.cardFaces,
      })
      .from(cards)
      .where(inArray(cards.oracleId, ids)),
    db
      .select({
        id: printings.id,
        oracleId: printings.oracleId,
        lang: printings.lang,
        looks: printings.looks,
        illustrationId: printings.illustrationId,
        imageSmall: printings.imageSmall,
        imageNormal: printings.imageNormal,
      })
      .from(printings)
      .where(inArray(printings.oracleId, ids)),
  ]);
  const copyOf = new Map(list.map((l) => [l.oracleId, l.copy]));
  const best = new Map<string, { p: (typeof prints)[number]; fit: number }>();
  for (const p of prints) {
    const copy = copyOf.get(p.oracleId);
    // Your own copy wins a tie, then English.
    const fit = fitter.printing(p) + (copy?.printingId === p.id && copy.fit >= FITS ? 0.01 : 0) + (p.lang === "en" ? 0.001 : 0);
    const had = best.get(p.oracleId);
    if (!had || fit > had.fit) best.set(p.oracleId, { p, fit });
  }
  const out = new Map<string, Shown>();
  for (const c of rows) {
    const b = best.get(c.oracleId);
    const pic = b && b.fit >= FITS && b.p.imageNormal ? b.p : undefined;
    out.set(c.oracleId, {
      card: {
        oracleId: c.oracleId,
        name: c.name,
        colorIdentity: c.colorIdentity,
        imageSmall: pic?.imageSmall ?? c.imageSmall,
        imageNormal: pic?.imageNormal ?? c.imageNormal,
        manaCost: c.manaCost,
        typeLine: c.typeLine,
        oracleText: c.oracleText,
        // A two-faced card in the look shows the look's picture, not its faces' usual ones.
        faces: c.cardFaces?.length
          ? c.cardFaces.map((f, i) => ({ name: f.name, manaCost: f.manaCost, typeLine: f.typeLine, oracleText: f.oracleText, imageNormal: pic && i === 0 ? pic.imageNormal ?? undefined : f.imageNormal }))
          : null,
      },
      matched: b && b.fit >= FITS ? fitter.matched(b.p) : [],
    });
  }
  return out;
}
