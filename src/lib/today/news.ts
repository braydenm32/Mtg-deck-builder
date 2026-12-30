import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionEvents, collectionItems, deckCards, decks, meta, printings } from "@/db/schema";
import type { FormatListChange } from "@/lib/cards/format-lists";
import type { SetInfo } from "@/lib/cards/new-sets";
import { identityWithin } from "@/lib/cards/normalize";
import { GAME_CHANGER_LIMIT, isFastManaGameChanger } from "@/lib/deck/bracket";
import { candidatePool, commandersOf, deckEdhrec } from "@/lib/deck/store";
import { targetBracketOf, type BuildSettings } from "@/lib/deck/status";
import { pickSwaps, type Swap } from "@/lib/deck/swaps";
import { readMeta } from "@/lib/meta";
import { DATA_VERSION } from "@/lib/versions";

/*
 * News for Today, each worked out once when something happens and kept in one `meta` row, so Today
 * reads it with the rest of its `meta` (one query for all of them, src/lib/meta.ts) and never
 * works anything out itself:
 *
 * - today:new-cards: after cards come in (a scan session or an import), which of your decks they'd
 *   improve, by the Upgrades tab's own swaps (pickSwaps in src/lib/deck/swaps.ts). Worked out in
 *   the background after Today is drawn, once the collection has changed and the adding has been
 *   quiet for a few minutes.
 * - today:new-set: when a new set's cards arrive (the nightly card check), the cards from it your
 *   decks would want, by the same scoring, as if you had a copy.
 * - today:format: when the banned list or the Game Changers change (the nightly format check), the
 *   cards you own and the decks they touch, and a deck that's now over its Game Changer limit.
 *
 * Each row goes when it's dismissed, or after its days are up. Writing one moves `version:data`, so
 * the Today page kept on the phone is saved again (public/sw.js).
 */

export const NEW_CARDS = "today:new-cards";
export const NEW_SET = "today:new-set";
export const FORMAT = "today:format";
export type NewsKey = typeof NEW_CARDS | typeof NEW_SET | typeof FORMAT;
export const NEWS_KEYS: NewsKey[] = [NEW_CARDS, NEW_SET, FORMAT];

const DAY = 86_400_000;
/** Copies added in the last week count as new. */
const NEW_WINDOW_DAYS = 7;
/** How long each row stays on Today unless dismissed. */
export const SHOW_DAYS: Record<NewsKey, number> = { [NEW_CARDS]: 7, [NEW_SET]: 21, [FORMAT]: 14 };
/** Adding has to have stopped this long before the new cards are looked at (a scan session in progress). */
const QUIET_MS = 5 * 60_000;
/** A set counts as new from its first previews until this long after its release. */
const SET_FRESH_DAYS = 30;
/** Most cards named for each deck. */
const PER_DECK = 4;
/** Decks the news looks at: the ones you play or are putting together. */
const ACTIVE = ["building", "built"] as const;

/** `image`: the card's small picture, on a new set's picks (Today's Coming up shows them). */
export type Pick = { oracleId: string; name: string; out: string; image?: string | null };
export type DeckPicks = { id: number; name: string; picks: Pick[] };

export type NewCardsNews = { at: string; upTo: string; basedOn?: string; cards: number; decks: DeckPicks[]; dismissedAt?: string };
/** `format`: bumped when what's kept changes shape, so the nightly check works it out again. */
export type NewSetNews = { at: string; basedOn?: string; format?: number; set?: SetInfo; cards: number; decks: DeckPicks[]; dismissedAt?: string };
/** 2: picks carry their pictures. */
const SET_FORMAT = 2;
export type FormatNews = {
  at: string;
  changes: FormatListChange[];
  owned: { oracleId: string; name: string }[];
  decks: { id: number; name: string; cards: string[]; over?: { count: number; limit: number; bracket: number } }[];
  dismissedAt?: string;
};
export type TodayNews = { newCards?: NewCardsNews; newSet?: NewSetNews; format?: FormatNews; collectionVersion?: string };

function parse<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/** The three rows and the collection's version, read with the page's other `meta` (no query of its own). */
export async function readTodayNews(db: Db): Promise<TodayNews> {
  const [a, b, c, v] = await Promise.all([readMeta(db, NEW_CARDS), readMeta(db, NEW_SET), readMeta(db, FORMAT), readMeta(db, "version:collection")]);
  return { newCards: parse(a), newSet: parse(b), format: parse(c), collectionVersion: v };
}

/** What Today shows: each row that has something in it, isn't dismissed and isn't past its days. */
export function newsToShow(news: TodayNews, now = Date.now()): Pick3 {
  const fresh = (key: NewsKey, n: { at: string; dismissedAt?: string } | undefined) => !!n && !n.dismissedAt && now - Date.parse(n.at) <= SHOW_DAYS[key] * DAY;
  return {
    newCards: fresh(NEW_CARDS, news.newCards) && news.newCards!.decks.length ? news.newCards : undefined,
    newSet: fresh(NEW_SET, news.newSet) && news.newSet!.decks.length && news.newSet!.set ? news.newSet : undefined,
    format: fresh(FORMAT, news.format) && (news.format!.owned.length || news.format!.decks.length) ? news.format : undefined,
  };
}
type Pick3 = Omit<TodayNews, "collectionVersion">;

/** Write a row, and move the data's version so the Today page kept on the phone is saved again. */
async function save(db: Db, key: NewsKey, value: unknown) {
  const v = JSON.stringify(value);
  const version = `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
  await db.batch([
    db.insert(meta).values({ key, value: v }).onConflictDoUpdate({ target: meta.key, set: { value: v } }),
    db.insert(meta).values({ key: DATA_VERSION, value: version }).onConflictDoUpdate({ target: meta.key, set: { value: version } }),
  ]);
}

/** Dismiss a row: it stays gone until there's new news for it. */
export async function dismissNews(db: Db, key: NewsKey, now = new Date()) {
  const n = parse<{ at: string }>(await readMeta(db, key));
  if (n) await save(db, key, { ...n, dismissedAt: now.toISOString() });
}

/* ------------------------------ the swaps ------------------------------ */

type DeckRow = typeof decks.$inferSelect;

/**
 * The Upgrades tab's swaps (collectionSwaps in src/lib/deck/swaps.ts) for one deck, with only `ids`
 * coming in: the pool holds just the deck's own cards and those, not the whole catalogue.
 * `pretend`: count those cards as owned (a new set's cards, to see which the deck would want).
 * `previews`: cards not out yet, by colour identity: Scryfall calls them not legal until their
 * release day, so they're let in by hand when they fit the deck's colours.
 */
export async function swapsFrom(db: Db, deck: DeckRow, ids: readonly string[], opts: { pretend?: boolean; previews?: ReadonlyMap<string, string> } = {}): Promise<Swap[]> {
  const cmdrs = await commandersOf(db, deck);
  if (!cmdrs.length || !ids.length) return [];
  const rows = await db
    .select({ id: deckCards.id, oracleId: deckCards.oracleId })
    .from(deckCards)
    .where(and(eq(deckCards.deckId, deck.id), eq(deckCards.board, "main")));
  const coming = new Set(ids);
  const previews = [...(opts.previews ?? [])].filter(([, ci]) => identityWithin(ci, deck.colorIdentity)).map(([id]) => id);
  const edh = await deckEdhrec(db, cmdrs[0].name, cmdrs[1]?.name, deck.theme);
  const pool = (
    await candidatePool(
      db,
      deck.colorIdentity,
      cmdrs.map((c) => c.oracleId),
      { excludeDeckId: deck.id, theme: deck.theme, edhrec: edh?.cards, include: [...rows.map((r) => r.oracleId), ...previews], only: [...new Set([...rows.map((r) => r.oracleId), ...ids])] },
    )
  )
    // Only the new cards can come in; the deck's own cards are there to be measured against.
    .map((c) => (coming.has(c.oracleId) ? (opts.pretend ? { ...c, available: Math.max(1, c.available) } : c) : { ...c, available: 0 }));
  const names = new Map(pool.map((c) => [c.oracleId, c.name]));
  const gc = new Set(pool.filter((c) => c.gameChanger).map((c) => c.oracleId));
  const fast = new Set(pool.filter(isFastManaGameChanger).map((c) => c.oracleId));
  return pickSwaps(
    rows.map((r) => ({ ...r, name: names.get(r.oracleId) ?? "" })),
    pool,
    {
      hasEdhrec: !!edh?.cards.length,
      bracket: targetBracketOf(deck.settings as BuildSettings),
      gameChangers: rows.filter((r) => gc.has(r.oracleId)).length + cmdrs.filter((c) => c.gameChanger).length,
      fastMana: rows.filter((r) => fast.has(r.oracleId)).length,
    },
  );
}

/** Each active deck's picks from `ids`, decks with none left out, most picks first. */
async function picksFor(db: Db, ids: readonly string[], opts: { pretend?: boolean; previews?: ReadonlyMap<string, string> } = {}): Promise<DeckPicks[]> {
  const active = await db.select().from(decks).where(inArray(decks.status, [...ACTIVE]));
  const out: DeckPicks[] = [];
  for (const d of active) {
    const swaps = await swapsFrom(db, d, ids, opts);
    if (swaps.length) out.push({ id: d.id, name: d.name, picks: swaps.slice(0, PER_DECK).map((s) => ({ oracleId: s.in.oracleId, name: s.in.name, out: s.out.name })) });
  }
  return out.sort((a, b) => b.picks.length - a.picks.length || a.name.localeCompare(b.name));
}

const distinct = (decksList: DeckPicks[]) => new Set(decksList.flatMap((d) => d.picks.map((p) => p.oracleId))).size;

/** The picks with each card's small picture: one read for all of them. */
async function withPictures(db: Db, found: DeckPicks[]): Promise<DeckPicks[]> {
  const ids = [...new Set(found.flatMap((d) => d.picks.map((p) => p.oracleId)))];
  if (!ids.length) return found;
  const rows = await db.select({ oracleId: cards.oracleId, image: cards.imageSmall }).from(cards).where(inArray(cards.oracleId, ids));
  const image = new Map(rows.map((r) => [r.oracleId, r.image]));
  return found.map((d) => ({ ...d, picks: d.picks.map((p) => ({ ...p, image: image.get(p.oracleId) ?? null })) }));
}

/* ---------------------------- new cards in ---------------------------- */

/**
 * After cards come in: which decks the week's new cards would improve. Cheap when nothing changed:
 * Today passes the collection's version, and a version already looked at costs nothing; otherwise one
 * indexed read says whether any cards were added since last time. Runs in the background
 * (after Today is drawn), not while the adding is still going.
 */
export async function refreshNewCards(db: Db, version: string | undefined, now = new Date()): Promise<NewCardsNews | undefined> {
  const saved = parse<NewCardsNews>(await readMeta(db, NEW_CARDS));
  if (version && saved?.basedOn === version) return saved;
  const [latest] = await db
    .select({ at: collectionEvents.at })
    .from(collectionEvents)
    .where(inArray(collectionEvents.kind, ["add", "import", "trade"]))
    .orderBy(desc(collectionEvents.at))
    .limit(1);
  if (!latest || (saved && latest.at <= saved.upTo)) {
    if (saved && version) await db.update(meta).set({ value: JSON.stringify({ ...saved, basedOn: version }) }).where(eq(meta.key, NEW_CARDS));
    return saved;
  }
  // Still adding (a scan session): look again on a later visit.
  if (now.getTime() - Date.parse(latest.at) < QUIET_MS) return saved;
  const since = new Date(now.getTime() - NEW_WINDOW_DAYS * DAY).toISOString();
  const added = await db.selectDistinct({ oracleId: collectionItems.oracleId }).from(collectionItems).where(gte(collectionItems.addedAt, since)).limit(1000);
  const found = await picksFor(
    db,
    added.map((r) => r.oracleId),
  );
  const next: NewCardsNews = { at: now.toISOString(), upTo: latest.at, basedOn: version, cards: distinct(found), decks: found };
  await save(db, NEW_CARDS, next);
  return next;
}

/* ------------------------------ new sets ------------------------------ */

/** The newest paper set still fresh: previews out, or released within the last month. */
export function freshSets(list: readonly SetInfo[], now = Date.now()): SetInfo[] {
  const from = new Date(now - SET_FRESH_DAYS * DAY).toISOString().slice(0, 10);
  return list.filter((s) => s.releasedAt && s.releasedAt >= from).sort((a, b) => (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""));
}

/**
 * The nightly check, once the card data is in: for the newest fresh set that has cards here, the
 * cards your decks would want. Worked out again only when the card data has changed since (new
 * previews arrive with the weekly download, the whole set on its release day).
 */
export async function refreshSetDigest(db: Db, list: readonly SetInfo[], now = new Date()): Promise<NewSetNews | undefined> {
  const [raw, cardData] = await Promise.all([readMeta(db, NEW_SET), readMeta(db, "bulk:default_cards:updated_at")]);
  const saved = parse<NewSetNews>(raw);
  if (saved && cardData && saved.basedOn === cardData && saved.format === SET_FORMAT) return saved;
  const today = now.toISOString().slice(0, 10);
  for (const set of freshSets(list, now.getTime())) {
    const rows = await db
      .selectDistinct({ oracleId: printings.oracleId, colorIdentity: cards.colorIdentity, legal: cards.legalCommander, typeLine: cards.typeLine, paper: cards.paper })
      .from(printings)
      .innerJoin(cards, eq(cards.oracleId, printings.oracleId))
      // Cards first printed here: reprints in the set are cards you could have had already.
      .where(and(eq(printings.setCode, set.code), sql`NOT EXISTS (SELECT 1 FROM printings p2 WHERE p2.oracle_id = ${printings.oracleId} AND p2.released_at < ${printings.releasedAt})`));
    // Not tokens; legal, or previews (not legal until the set is out).
    const upcoming = (set.releasedAt ?? "") > today;
    const usable = rows.filter((r) => r.paper && !/^(Token|Card|Emblem)\b/.test(r.typeLine) && (r.legal === "legal" || (upcoming && r.legal === "not_legal")));
    const ids = usable.map((r) => r.oracleId);
    if (!ids.length) continue;
    const previews = new Map(usable.filter((r) => r.legal !== "legal").map((r) => [r.oracleId, r.colorIdentity]));
    const found = await withPictures(db, await picksFor(db, ids, { pretend: true, previews }));
    const sameSet = saved?.set?.code === set.code;
    const next: NewSetNews = {
      at: sameSet && saved ? saved.at : now.toISOString(),
      basedOn: cardData,
      format: SET_FORMAT,
      set,
      cards: distinct(found),
      decks: found,
      // Dismissed stays dismissed for the same set, unless it now has more to say.
      ...(sameSet && saved?.dismissedAt && distinct(found) <= saved.cards ? { dismissedAt: saved.dismissedAt } : {}),
    };
    await save(db, NEW_SET, next);
    return next;
  }
  const none: NewSetNews = { at: now.toISOString(), basedOn: cardData, format: SET_FORMAT, cards: 0, decks: [] };
  await save(db, NEW_SET, none);
  return none;
}

/* --------------------------- format changes --------------------------- */

/**
 * The nightly format check found changes: keep the ones that touch you (cards you own, decks that
 * run them) for Today, with any deck now over its bracket's Game Changer limit. Nothing is kept when
 * the changes touch none of your cards.
 */
export async function noteFormatChanges(db: Db, changed: readonly FormatListChange[], now = new Date()): Promise<FormatNews | undefined> {
  if (!changed.length) return undefined;
  const ids = changed.map((c) => c.oracleId);
  const [owned, inDecks] = await Promise.all([
    db.selectDistinct({ oracleId: collectionItems.oracleId }).from(collectionItems).where(inArray(collectionItems.oracleId, ids)),
    db
      .selectDistinct({ deckId: deckCards.deckId })
      .from(deckCards)
      .innerJoin(decks, eq(decks.id, deckCards.deckId))
      .where(and(inArray(deckCards.oracleId, ids), inArray(deckCards.board, ["main", "commander"]), sql`${decks.status} <> 'retired'`)),
  ]);
  const deckIds = inDecks.map((r) => r.deckId);
  // Each touched deck's cards and Game Changers as they are now (the flags are already updated).
  const [deckRows, rows] = deckIds.length
    ? await Promise.all([
        db.select().from(decks).where(inArray(decks.id, deckIds)),
        db
          .select({ deckId: deckCards.deckId, oracleId: deckCards.oracleId, gameChanger: cards.gameChanger })
          .from(deckCards)
          .innerJoin(cards, eq(cards.oracleId, deckCards.oracleId))
          .where(and(inArray(deckCards.deckId, deckIds), inArray(deckCards.board, ["main", "commander"]))),
      ])
    : [[], []];
  const byId = new Map(changed.map((c) => [c.oracleId, c]));
  const news: FormatNews = {
    at: now.toISOString(),
    changes: [...changed],
    owned: owned.map((o) => ({ oracleId: o.oracleId, name: byId.get(o.oracleId)!.name })),
    decks: deckRows
      .map((d) => {
        const mine = rows.filter((r) => r.deckId === d.id);
        const bracket = targetBracketOf(d.settings as BuildSettings);
        const count = mine.filter((r) => r.gameChanger).length;
        const limit = GAME_CHANGER_LIMIT[bracket];
        // Over only when a change put it over: a card that became a Game Changer is in it.
        const newGc = mine.some((r) => byId.get(r.oracleId)?.gameChanger === true);
        return {
          id: d.id,
          name: d.name,
          cards: [...new Set(mine.filter((r) => byId.has(r.oracleId)).map((r) => byId.get(r.oracleId)!.name))],
          ...(newGc && count > limit ? { over: { count, limit, bracket } } : {}),
        };
      })
      .sort((a, b) => Number(!!b.over) - Number(!!a.over) || a.name.localeCompare(b.name)),
  };
  if (!news.owned.length && !news.decks.length) return undefined;
  await save(db, FORMAT, news);
  return news;
}

/** "now banned", "no longer banned", "now a Game Changer", "no longer a Game Changer". */
export function changeLabel(c: FormatListChange): string {
  const parts: string[] = [];
  if (c.legalCommander === "banned") parts.push("now banned");
  else if (c.legalCommander === "legal") parts.push("no longer banned");
  if (c.gameChanger === true) parts.push("now a Game Changer");
  else if (c.gameChanger === false) parts.push("no longer a Game Changer");
  return parts.join(", ") || "changed";
}
