import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionEvents, collectionItems, edhrecCache, meta, printings, valueHistory } from "@/db/schema";
import { normName } from "@/lib/cards/normalize";
import { localDay } from "@/lib/collection/reprints";
import { playWords, type PlayLine } from "@/lib/deck/games";
import { edhrecEnabled, fetchIfStale } from "@/lib/edhrec/client";
import { readMeta } from "@/lib/meta";
import type { NewSetNews } from "./news";

export { HOME_SECTIONS, homeShows, type HomeChoice, type HomeSection } from "./sections";

/*
 * Today as a home screen: what sits under "Needs you". None of it is a job; it's there to look at,
 * and each section can be switched off in Settings.
 *
 * - Pick up where you left off: the deck you changed or played last, and its next step.
 * - From your boxes: one commander you own and haven't built, a different one each day, from the
 *   ranking Find a commander keeps (src/lib/deck/ready.ts).
 * - This week in Commander: EDHREC's most built commanders of the past week and the cards on the
 *   rise, marked where you own them. Kept in `meta` (today:week) and brought up to date after the
 *   page has gone out, at most once a day, so Today never waits on EDHREC.
 * - Coming up: the next set, the days to go, and its cards your decks would want (the new-set news
 *   the nightly card check already works out, src/lib/today/news.ts).
 * - Lately: cards added this week, your last game, and the collection's value as a small chart.
 *
 * Today reads the kept rows with the rest of its `meta` (one query for all of them), so the new
 * sections add three small indexed reads to the page and nothing else.
 */

const DAY = 86_400_000;

/* ------------------------- pick up where you left off ------------------------- */

export type ResumeDeck = {
  id: number;
  name: string;
  status: "idea" | "building" | "built" | "retired";
  updatedAt: string;
  commanders: readonly unknown[];
  progress: { placed: number; of: number; total: number };
  toAcquire: number;
};

/** The deck you changed or played last (retired decks left out). */
export function resumeDeck<D extends ResumeDeck>(decks: readonly D[], played: ReadonlyMap<number, PlayLine>): D | undefined {
  // A game's date ("2026-12-27") sorts before any change made that day, which is fine: either way it's that deck.
  const last = (d: D) => {
    const game = played.get(d.id)?.lastPlayed ?? "";
    return game > d.updatedAt ? game : d.updatedAt;
  };
  return decks.filter((d) => d.status !== "retired").sort((a, b) => last(b).localeCompare(last(a)))[0];
}

export type ResumeStep = { line: string; label: string; href: string };

/** One line on where the deck stands and the one place to go next, from what My decks already knows. */
export function resumeStep(d: ResumeDeck, played: PlayLine | undefined, day: (iso: string) => string): ResumeStep {
  const base = `/decks/${d.id}`;
  const cards = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;
  if (d.progress.total <= d.commanders.length) return { line: "Nothing picked yet", label: "Build it", href: base };
  if (d.status === "idea") return { line: `An idea so far · ${d.progress.placed} of ${d.progress.of} in hand`, label: "Open", href: base };
  if (d.status === "building" && d.progress.placed < d.progress.of) {
    const open = d.progress.of - d.progress.placed;
    return d.toAcquire > 0
      ? { line: `${cards(d.toAcquire)} to get`, label: "See list", href: `${base}/missing` }
      : { line: `${cards(open)} still to place`, label: "See them", href: `${base}/missing` };
  }
  if (d.status === "building") return { line: "Every card is in hand", label: "Playtest", href: `${base}/playtest` };
  return { line: played ? playWords(played, day) : "Built and not played yet", label: "Play", href: `${base}/play` };
}

/* ------------------------------ from your boxes ------------------------------ */

/** Commanders the daily pick is drawn from: the readiest few, so it's always one worth a look. */
export const BOX_PICKS = 12;

/**
 * One of `list` for `day` ("2026-12-30"): the same all day, the next one tomorrow, round and round.
 * Undefined for an empty list.
 */
export function pickOfDay<T>(list: readonly T[], day: string): T | undefined {
  if (!list.length) return undefined;
  const n = Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY);
  return list[((Number.isFinite(n) ? n : 0) % list.length + list.length) % list.length];
}

/* --------------------------- this week in Commander --------------------------- */

export const WEEK = "today:week";
const WEEK_PAGES = { commanders: "commanders/week", cards: "top/week" } as const;
/** Shown of each list. */
export const WEEK_SHOWN = 6;
/** EDHREC is asked for the two lists at most this often. */
const WEEK_FRESH_MS = DAY;

export type WeekCard = { oracleId: string; name: string; image: string | null; decks: number; owned: boolean };
export type WeekNews = {
  /** When EDHREC was last asked. */
  at: string;
  /** The collection's version the "yours" marks were worked out under. */
  basedOn?: string;
  commanders: WeekCard[];
  cards: WeekCard[];
};

export async function readWeek(db: Db): Promise<WeekNews | undefined> {
  const raw = await readMeta(db, WEEK);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as WeekNews;
  } catch {
    return undefined;
  }
}

/** Time to look again: nothing kept, a day old, or your cards have changed (the "yours" marks). */
export function weekDue(week: WeekNews | undefined, collectionVersion: string | undefined, now = Date.now()): boolean {
  if (!week) return true;
  if (now - Date.parse(week.at) >= WEEK_FRESH_MS) return true;
  return !!collectionVersion && week.basedOn !== collectionVersion;
}

type RawView = { id?: string; name?: string; num_decks?: number; trend_zscore?: number };

function viewsOf(json: string | undefined): RawView[] {
  if (!json) return [];
  try {
    const page = JSON.parse(json) as { container?: { json_dict?: { cardlists?: { cardviews?: RawView[] }[] } } };
    return (page.container?.json_dict?.cardlists?.[0]?.cardviews ?? []).filter((v) => typeof v?.name === "string" && v.name);
  } catch {
    return [];
  }
}

/** The week's most built commanders, in EDHREC's order. */
export function topOfWeek(views: readonly RawView[], n = WEEK_SHOWN): RawView[] {
  return views.slice(0, n);
}

/**
 * The cards on the rise: of the week's most played cards, the ones climbing fastest (EDHREC's trend
 * number). The most played themselves are Sol Ring and Arcane Signet every week. Falls back to the
 * list's own order when a page carries no trend numbers.
 */
export function risingOfWeek(views: readonly RawView[], n = WEEK_SHOWN): RawView[] {
  if (!views.some((v) => typeof v.trend_zscore === "number")) return views.slice(0, n);
  return views
    .filter((v) => typeof v.trend_zscore === "number" && v.trend_zscore > 0)
    .sort((a, b) => b.trend_zscore! - a.trend_zscore!)
    .slice(0, n);
}

/**
 * Bring the week's lists up to date: ask EDHREC when the kept copy is a day old (two small pages),
 * then match the names to cards and mark the ones you own. Runs after Today has gone out. Returns
 * what was kept before when EDHREC is switched off or can't be reached and there's nothing new.
 */
export async function refreshWeek(db: Db, collectionVersion: string | undefined, opts: { now?: Date; fetchImpl?: (url: string) => Promise<Response> } = {}): Promise<WeekNews | undefined> {
  const now = opts.now ?? new Date();
  const saved = await readWeek(db);
  const asked = !saved || now.getTime() - Date.parse(saved.at) >= WEEK_FRESH_MS;
  if (asked && edhrecEnabled()) {
    for (const path of Object.values(WEEK_PAGES)) await fetchIfStale(db, path, { fetchImpl: opts.fetchImpl, maxAgeMs: WEEK_FRESH_MS }).catch(() => false);
  }
  const pages = await db
    .select({ key: edhrecCache.key, json: edhrecCache.json })
    .from(edhrecCache)
    .where(and(inArray(edhrecCache.key, Object.values(WEEK_PAGES)), eq(edhrecCache.status, 200)));
  const json = (key: string) => pages.find((p) => p.key === key)?.json;
  const commanders = topOfWeek(viewsOf(json(WEEK_PAGES.commanders)));
  const rising = risingOfWeek(viewsOf(json(WEEK_PAGES.cards)));
  if (!commanders.length && !rising.length) return saved;

  // Each entry names a printing (Scryfall's id) and the card's name: the id first, the name for the rest.
  const all = [...commanders, ...rising];
  const ids = [...new Set(all.map((v) => v.id).filter((id): id is string => !!id))];
  const byPrinting = ids.length
    ? await db
        .select({ id: printings.id, oracleId: cards.oracleId, name: cards.name, image: cards.imageSmall })
        .from(printings)
        .innerJoin(cards, eq(cards.oracleId, printings.oracleId))
        .where(inArray(printings.id, ids))
    : [];
  const found = new Map<RawView, { oracleId: string; name: string; image: string | null }>();
  for (const v of all) {
    const hit = byPrinting.find((p) => p.id === v.id);
    if (hit) found.set(v, hit);
  }
  const unnamed = all.filter((v) => !found.has(v));
  if (unnamed.length) {
    const names = [...new Set(unnamed.map((v) => normName(v.name!.split(" // ")[0])))];
    const rows = await db
      .select({ oracleId: cards.oracleId, name: cards.name, image: cards.imageSmall, norm: cards.normName, front: cards.normFrontName })
      .from(cards)
      .where(sql`${inArray(cards.normName, names)} OR ${inArray(cards.normFrontName, names)}`);
    for (const v of unnamed) {
      const n = normName(v.name!.split(" // ")[0]);
      const hit = rows.find((r) => r.norm === n) ?? rows.find((r) => r.front === n);
      if (hit) found.set(v, hit);
    }
  }
  const oracleIds = [...new Set([...found.values()].map((f) => f.oracleId))];
  const mine = oracleIds.length
    ? await db
        .selectDistinct({ oracleId: collectionItems.oracleId })
        .from(collectionItems)
        .where(and(inArray(collectionItems.oracleId, oracleIds), eq(collectionItems.proxy, false)))
    : [];
  const owned = new Set(mine.map((m) => m.oracleId));
  const shape = (views: RawView[]): WeekCard[] =>
    views.flatMap((v) => {
      const f = found.get(v);
      return f ? [{ oracleId: f.oracleId, name: f.name, image: f.image, decks: v.num_decks ?? 0, owned: owned.has(f.oracleId) }] : [];
    });
  const next: WeekNews = { at: asked ? now.toISOString() : saved!.at, basedOn: collectionVersion, commanders: shape(commanders), cards: shape(rising) };
  const value = JSON.stringify(next);
  // No version moves: the page saved on the phone can show the lists as they were at its last save.
  await db.insert(meta).values({ key: WEEK, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  return next;
}

/* --------------------------------- coming up --------------------------------- */

/** A set stays on Today this long after it's out. */
const OUT_DAYS = 14;
/** Cards shown for it. */
const SET_CARDS = 6;

export type ComingUp = {
  name: string;
  releasedAt: string;
  /** Days until it's out; 0 on the day and after. */
  daysToGo: number;
  out: boolean;
  /** Cards from it your decks would want (all of them, not only the ones shown). */
  cards: number;
  picks: { oracleId: string; name: string; image?: string | null; deck: string }[];
};

/**
 * The next set, from the news the nightly card check keeps: shown from its first previews until two
 * weeks after it's out, whether or not its row under "Needs you" was dismissed. `today`: YYYY-MM-DD.
 */
export function comingUp(news: NewSetNews | undefined, today: string): ComingUp | undefined {
  const set = news?.set;
  if (!set?.releasedAt) return undefined;
  const days = Math.round((Date.parse(`${set.releasedAt}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
  if (!Number.isFinite(days) || days < -OUT_DAYS) return undefined;
  const seen = new Set<string>();
  const picks: ComingUp["picks"] = [];
  // One card from each deck in turn, so every deck with something to gain gets a mention.
  const lists = news!.decks.map((d) => ({ deck: d.name, picks: [...d.picks] }));
  while (picks.length < SET_CARDS && lists.some((l) => l.picks.length)) {
    for (const l of lists) {
      const p = l.picks.shift();
      if (!p || seen.has(p.oracleId)) continue;
      seen.add(p.oracleId);
      picks.push({ oracleId: p.oracleId, name: p.name, image: p.image, deck: l.deck });
      if (picks.length >= SET_CARDS) break;
    }
  }
  return { name: set.name, releasedAt: set.releasedAt, daysToGo: Math.max(0, days), out: days <= 0, cards: news!.cards, picks };
}

/* ----------------------------------- lately ----------------------------------- */

/** The newest additions shown as pictures. */
const NEW_SHOWN = 5;
/** Days of value on the small chart. */
export const VALUE_DAYS = 30;

export type Lately = {
  /** Copies in over the last seven days, net of anything taken back out by an undo. */
  added: number;
  newest: { oracleId: string; name: string; image: string | null }[];
  /** The collection's value by day, oldest first (US dollars). */
  value: { date: string; usd: number }[];
};

/** Three small reads, each along an index: the week's additions, the newest few with pictures, a month of value. */
export async function lately(db: Db, now = new Date()): Promise<Lately> {
  const weekAgo = new Date(now.getTime() - 7 * DAY).toISOString();
  const [[sum], newest, value] = await Promise.all([
    db
      .select({ n: sql<number>`COALESCE(SUM(${collectionEvents.quantity}), 0)` })
      .from(collectionEvents)
      .where(and(gte(collectionEvents.at, weekAgo), inArray(collectionEvents.kind, ["add", "import", "trade"]))),
    db
      .select({ oracleId: cards.oracleId, name: cards.name, image: cards.imageSmall })
      .from(collectionEvents)
      .innerJoin(cards, eq(cards.oracleId, collectionEvents.oracleId))
      .where(and(gte(collectionEvents.at, weekAgo), eq(collectionEvents.kind, "add")))
      .orderBy(desc(collectionEvents.at), desc(collectionEvents.id))
      .limit(NEW_SHOWN * 4),
    db
      .select({ date: valueHistory.date, usd: valueHistory.usd })
      .from(valueHistory)
      // The daily price run stamps each day in UTC (src/lib/prices/daily.ts).
      .where(gte(valueHistory.date, new Date(now.getTime() - VALUE_DAYS * DAY).toISOString().slice(0, 10)))
      .orderBy(valueHistory.date),
  ]);
  const seen = new Set<string>();
  return {
    added: Math.max(0, Number(sum?.n ?? 0)),
    newest: newest.filter((c) => !seen.has(c.oracleId) && seen.add(c.oracleId)).slice(0, NEW_SHOWN),
    value: value.filter((v): v is { date: string; usd: number } => typeof v.usd === "number"),
  };
}

/** The day's date in the app's time zone ("2026-12-30"). */
export { localDay as today };
