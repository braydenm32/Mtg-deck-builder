import { and, asc, gte, lt, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionEvents, decks, games, valueHistory } from "@/db/schema";
import { startOfDay } from "@/lib/format";
import { keptMilestones, type Milestone } from "@/lib/milestones";

/*
 * The recap: a month or a year in cards. What came in, the best of it, what was played and won,
 * the decks started, how the collection's value moved and the milestones reached, all from records
 * the app already keeps (the activity log, the game log, the daily value, the decks). The page
 * shows it and can hand it over as a picture to share (/api/recap/picture).
 *
 * The app began keeping the activity log in November 2026, so earlier periods have little to say.
 */

export type RecapPeriod = {
  kind: "month" | "year";
  /** "2026-12" or "2026": what the address carries (?p=). */
  key: string;
  /** "December 2026" or "2026". */
  label: string;
  /** First day, and the day after the last (YYYY-MM-DD, the app's time zone). */
  from: string;
  to: string;
};

const pad = (n: number) => String(n).padStart(2, "0");

function monthPeriod(year: number, month: number): RecapPeriod {
  const next = month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01`;
  const label = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-AU", { timeZone: "UTC", month: "long", year: "numeric" });
  return { kind: "month", key: `${year}-${pad(month)}`, label, from: `${year}-${pad(month)}-01`, to: next };
}

const yearPeriod = (year: number): RecapPeriod => ({ kind: "year", key: String(year), label: String(year), from: `${year}-01-01`, to: `${year + 1}-01-01` });

/** The period an address names ("2026-12", "2026"); this month when it names none or nonsense. `today`: YYYY-MM-DD. */
export function recapPeriod(key: string | undefined, today: string): RecapPeriod {
  const month = /^(\d{4})-(\d{2})$/.exec(key ?? "");
  if (month && Number(month[2]) >= 1 && Number(month[2]) <= 12 && Number(month[1]) >= 2000) return monthPeriod(Number(month[1]), Number(month[2]));
  const year = /^(\d{4})$/.exec(key ?? "");
  if (year && Number(year[1]) >= 2000) return yearPeriod(Number(year[1]));
  return monthPeriod(Number(today.slice(0, 4)), Number(today.slice(5, 7)));
}

/** The month before a day's month: the recap that's just become complete. */
export function lastMonth(today: string): RecapPeriod {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return month === 1 ? monthPeriod(year - 1, 12) : monthPeriod(year, month - 1);
}

/** How many days into a month Today still points at the month just finished. */
const JUST_DONE_DAYS = 7;

/** In a month's first week: the month that just finished, whose recap is now complete. Undefined after that. */
export function recapJustDone(today: string): RecapPeriod | undefined {
  return Number(today.slice(8, 10)) <= JUST_DONE_DAYS ? lastMonth(today) : undefined;
}

/** Months offered as chips, newest first. */
const MONTHS_OFFERED = 3;

/**
 * The periods to offer: this month and the two before, then this year and last, none from before
 * anything was recorded (`earliest`, a day; everything is offered when it isn't known).
 */
export function recapChoices(today: string, earliest?: string): RecapPeriod[] {
  const out: RecapPeriod[] = [];
  let p = recapPeriod(undefined, today);
  for (let i = 0; i < MONTHS_OFFERED; i++) {
    if (i > 0 && earliest && p.to <= earliest) break;
    out.push(p);
    p = lastMonth(p.from);
  }
  const year = Number(today.slice(0, 4));
  out.push(yearPeriod(year));
  if (earliest && earliest < `${year}-01-01`) out.push(yearPeriod(year - 1));
  return out;
}

export type RecapCard = { oracleId: string; name: string; image: string | null; priceUsd: number | null; quantity: number };

export type Recap = {
  period: RecapPeriod;
  /** Copies that came in (added, imported, traded for), less what an undone import or a trade took out. */
  added: number;
  /** Different cards among the ones added one at a time. */
  different: number;
  /** The pick of what was added: the dearest (or, with prices hidden, the most played). */
  top: RecapCard[];
  sold: { copies: number; usd: number };
  games: { played: number; wins: number; decks: { deckId: number; name: string; played: number; wins: number }[] };
  newDecks: { id: number; name: string }[];
  /** The collection's value on the first and last day recorded in the period (US dollars), with two or more days. */
  value: { from: number; to: number } | null;
  /** Milestones reached in the period, newest first. */
  firsts: Milestone[];
};

const TOP_SHOWN = 6;
const DECKS_SHOWN = 3;

export async function loadRecap(db: Db, period: RecapPeriod, opts: { prices?: boolean } = {}): Promise<Recap> {
  const from = startOfDay(period.from).toISOString();
  const to = startOfDay(period.to).toISOString();
  const inPeriod = and(gte(collectionEvents.at, from), lt(collectionEvents.at, to));
  const [[sums], top, gameRows, deckRows, values, kept] = await Promise.all([
    db
      .select({
        added: sql<number>`COALESCE(SUM(CASE WHEN ${collectionEvents.kind} IN ('add', 'import', 'trade') THEN ${collectionEvents.quantity} ELSE 0 END), 0)`,
        different: sql<number>`COUNT(DISTINCT CASE WHEN ${collectionEvents.kind} = 'add' AND ${collectionEvents.quantity} > 0 THEN ${collectionEvents.oracleId} END)`,
        sold: sql<number>`COALESCE(SUM(CASE WHEN ${collectionEvents.kind} = 'sold' THEN -${collectionEvents.quantity} ELSE 0 END), 0)`,
        soldUsd: sql<number>`COALESCE(SUM(CASE WHEN ${collectionEvents.kind} = 'sold' THEN -${collectionEvents.quantity} * COALESCE(${collectionEvents.priceUsd}, 0) ELSE 0 END), 0)`,
      })
      .from(collectionEvents)
      .where(inPeriod),
    // The period's adds only (the log's time index), each joined to its card and printing by key.
    db.all<Record<string, unknown>>(sql`
      SELECT e.oracle_id, c.name, p.image_normal AS image, COALESCE(p.price_usd, p.price_usd_foil) AS price, SUM(e.quantity) AS quantity
      FROM collection_events e
      JOIN cards c ON c.oracle_id = e.oracle_id
      JOIN printings p ON p.id = e.printing_id
      WHERE e.at >= ${from} AND e.at < ${to} AND e.kind = 'add' AND e.quantity > 0
      GROUP BY e.oracle_id
      ORDER BY ${opts.prices === false ? sql`c.edhrec_rank IS NULL, c.edhrec_rank` : sql`price IS NULL, price DESC`}, c.name
      LIMIT ${TOP_SHOWN}`),
    db
      .select({ deckId: games.deckId, result: games.result, name: decks.name })
      .from(games)
      .leftJoin(decks, sql`${decks.id} = ${games.deckId}`)
      .where(and(gte(games.playedAt, period.from), lt(games.playedAt, period.to))),
    db.select({ id: decks.id, name: decks.name }).from(decks).where(and(gte(decks.createdAt, from), lt(decks.createdAt, to))).orderBy(asc(decks.createdAt)),
    db.select({ date: valueHistory.date, usd: valueHistory.usd }).from(valueHistory).where(and(gte(valueHistory.date, period.from), lt(valueHistory.date, period.to))).orderBy(asc(valueHistory.date)),
    keptMilestones(db),
  ]);

  const byDeck = new Map<number, { deckId: number; name: string; played: number; wins: number }>();
  for (const g of gameRows) {
    const d = byDeck.get(g.deckId) ?? { deckId: g.deckId, name: g.name ?? "Deleted deck", played: 0, wins: 0 };
    byDeck.set(g.deckId, { ...d, played: d.played + 1, wins: d.wins + (g.result === "win" ? 1 : 0) });
  }
  const priced = values.filter((v): v is { date: string; usd: number } => typeof v.usd === "number");
  return {
    period,
    added: Math.max(0, Number(sums?.added ?? 0)),
    different: Number(sums?.different ?? 0),
    top: top.map((r) => ({ oracleId: String(r.oracle_id), name: String(r.name), image: (r.image as string | null) ?? null, priceUsd: r.price == null ? null : Number(r.price), quantity: Number(r.quantity) })),
    sold: { copies: Number(sums?.sold ?? 0), usd: Number(sums?.soldUsd ?? 0) },
    games: {
      played: gameRows.length,
      wins: gameRows.filter((g) => g.result === "win").length,
      decks: [...byDeck.values()].sort((a, b) => b.played - a.played || b.wins - a.wins || a.name.localeCompare(b.name)).slice(0, DECKS_SHOWN),
    },
    newDecks: deckRows,
    value: priced.length >= 2 ? { from: priced[0].usd, to: priced[priced.length - 1].usd } : null,
    firsts: kept.reached.filter((m) => m.at >= period.from && m.at < period.to),
  };
}

/** Nothing was recorded in the period. */
export function recapIsEmpty(r: Recap): boolean {
  return !r.added && !r.games.played && !r.newDecks.length && !r.sold.copies && !r.firsts.length && !r.top.length;
}

export type RecapStat = { value: string; label: string };

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const fmt = (n: number) => n.toLocaleString("en-AU");

/**
 * The recap's headline numbers, most telling first, for the page's tiles and the picture: only the
 * ones with something to say. `money` formats US dollars the way Settings asks (undefined: prices hidden).
 */
export function recapStats(r: Recap, money?: (usd: number) => string): RecapStat[] {
  const out: RecapStat[] = [];
  if (r.added) out.push({ value: fmt(r.added), label: `${plural(r.added, "card", "cards")} added` });
  if (r.games.played) out.push({ value: fmt(r.games.played), label: `${plural(r.games.played, "game", "games")} played` });
  if (r.games.played) out.push({ value: fmt(r.games.wins), label: plural(r.games.wins, "win", "wins") });
  if (r.newDecks.length) out.push({ value: fmt(r.newDecks.length), label: `new ${plural(r.newDecks.length, "deck", "decks")}` });
  if (money && r.value && Math.abs(r.value.to - r.value.from) >= 0.5) {
    const change = r.value.to - r.value.from;
    out.push({ value: `${change > 0 ? "+" : "−"}${money(Math.abs(change))}`, label: "collection value" });
  }
  if (r.sold.copies) out.push({ value: fmt(r.sold.copies), label: `${plural(r.sold.copies, "card", "cards")} sold` });
  return out;
}

/** The earliest day anything was recorded (the first activity or game), for which periods to offer. */
export async function recapEarliest(db: Db): Promise<string | undefined> {
  const [[event], [game]] = await Promise.all([
    db.select({ at: sql<string | null>`MIN(${collectionEvents.at})` }).from(collectionEvents),
    db.select({ at: sql<string | null>`MIN(${games.playedAt})` }).from(games),
  ]);
  const days = [event?.at?.slice(0, 10), game?.at ?? undefined].filter((d): d is string => !!d).sort();
  return days[0];
}
