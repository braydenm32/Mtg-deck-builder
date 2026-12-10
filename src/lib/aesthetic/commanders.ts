import { eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems, printings } from "@/db/schema";
import { cardNameRows, type NameRow } from "@/lib/cards/name-cache";
import { identityWithin } from "@/lib/cards/normalize";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { isBasicLand } from "@/lib/deck/build";
import type { CommanderSuggestion } from "@/lib/deck/suggest";
import { lookFitter, type LookFitter } from "./data";
import { copyLooks } from "./looks";
import { FITS, hasAesthetic, type Aesthetic } from "./settings";

/*
 * Commanders for a look: the deck starts from how it should look (a vibe, what the art shows, full
 * art, an artist) instead of a theme. A commander suits the look when its own art is in it (it's
 * the card everyone sees), and more so the more of your cards in its colours are in the look.
 *
 * Reads: your copies with their printings (one query, as the Look tab does), the commander list
 * from the in-memory card names, and, for printing looks, each commander's looks (by ID, kept in
 * memory with the card names). Then the shown commanders' rows and printings, by ID. Never a whole table.
 */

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

/** Every commander's printing looks (cards.looks), by oracle ID: read by ID, kept as long as the card names are (refreshed with them). */
const looksCache = new WeakMap<NameRow[], Promise<Map<string, string[]>>>();

function commanderLooks(db: Db, names: NameRow[]): Promise<Map<string, string[]>> {
  const hit = looksCache.get(names);
  if (hit) return hit;
  const looks = (async () => {
    const out = new Map<string, string[]>();
    for (const part of chunks(names.filter(isCommander).map((c) => c.oracleId), 400)) {
      const rows = await db.select({ oracleId: cards.oracleId, looks: cards.looks }).from(cards).where(inArray(cards.oracleId, part));
      for (const r of rows) out.set(r.oracleId, r.looks ?? []);
    }
    return out;
  })();
  looks.catch(() => looksCache.delete(names));
  looksCache.set(names, looks);
  return looks;
}

const isCommander = (c: NameRow) => c.canBeCommander && c.legalCommander === "legal" && !NON_DECK_LAYOUTS.includes(c.layout);

/**
 * Commanders for a look, best first: ones you own, then others you'd buy or proxy. `colors` (WUBRG,
 * "" for colourless) keeps only that exact colour identity. Each list holds up to `limit`.
 */
export async function commandersForLook(db: Db, aesthetic: Aesthetic, opts: { colors?: string; limit?: number } = {}): Promise<LookCommanders> {
  const limit = opts.limit ?? 12;
  const empty: LookCommanders = { owned: [], others: [], moreOwned: false, moreOthers: false, ownedInLook: 0 };
  if (!hasAesthetic(aesthetic)) return empty;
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
  // Printing looks need each commander's looks, unless art tags already check every printing.
  const looks = aesthetic.looks?.length && !aesthetic.tags?.length ? await commanderLooks(db, names) : undefined;

  const ranked = commanders.map((c) => {
    const cardFit = fitter.card({ oracleId: c.oracleId, looks: looks?.get(c.oracleId) ?? [] });
    const own = bestCopy.get(c.oracleId);
    const artFit = Math.max(cardFit, own?.fit ?? 0);
    const fitting = Math.max(0, usable(c));
    // The commander's art leads (it's the face of the deck), then your cards in the look; popularity breaks ties.
    const popular = c.edhrecRank ? 0.5 * Math.max(0, 3 - Math.log10(c.edhrecRank)) : 0;
    // Weighted so the art outweighs a wider colour identity's extra cards (five colours can always play more of yours).
    // With a vibe, many commanders fit fully, so how strongly their art has it counts too.
    const vibe = artFit >= FITS ? Math.max(0, fitter.vibeStrength(c.oracleId)) : 0;
    const score = 8 * artFit + 2 * vibe + Math.log2(fitting + 1) + popular;
    return { c, owned: !!own, copyFits: !!own && own.fit >= FITS, artFit, fitting, score };
  });
  const order = (a: (typeof ranked)[number], b: (typeof ranked)[number]) => b.score - a.score || a.c.name.localeCompare(b.c.name);
  // Yours: its art fits, or plenty of your cards in its colours do. Others: only ones whose art is in the look.
  const ownedAll = ranked.filter((r) => r.owned && (r.artFit >= FITS || r.fitting >= 5)).sort(order);
  const othersAll = ranked.filter((r) => !r.owned && r.artFit >= FITS).sort(order);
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
    parts.push(`${r.fitting.toLocaleString("en-US")} of your cards in its colours fit`);
    return {
      ...d.card,
      owned: r.owned,
      fitting: r.fitting,
      edhrecDecks: 0,
      selfFit: r.artFit,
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
