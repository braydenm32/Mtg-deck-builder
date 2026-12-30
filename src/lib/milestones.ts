import { asc, min } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, decks, games, meta, valueHistory } from "@/db/schema";
import { localDay } from "@/lib/collection/reprints";
import { wholeCollectionTotals } from "@/lib/collection/summary";
import { listWords } from "@/lib/deck/plays";
import { readMeta } from "@/lib/meta";
import { COLLECTION_VERSION, DATA_VERSION, NO_VERSION } from "@/lib/versions";

/*
 * Milestones: a quiet list of firsts and round numbers (1,000 cards, a deck in every colour, a first
 * win with each deck), worked out from what the app already keeps: the collection's size day by
 * day, the decks and the game log. Nothing asks you to chase one.
 *
 * The day each was reached comes from the data where it says (a game's date, the day the card count
 * crossed the line). Where it can't, the day it was first noticed is kept in `meta`
 * (milestones:reached), so a milestone keeps its date and stays on the list even if the numbers
 * later dip (a deck deleted, cards sold). Ones reached before the app kept track have no date.
 */

export type MilestoneGroup = "cards" | "decks" | "games";
/** `at`: the day it was reached (YYYY-MM-DD), or "" when that was before the app kept track. */
export type Milestone = { id: string; group: MilestoneGroup; title: string; at: string };
/** One still ahead, with how far off it is: "312 to go". */
export type Ahead = { id: string; group: MilestoneGroup; title: string; left: string };

export type MilestoneFacts = {
  /** Real cards in the collection now (proxies left out). */
  copies: number;
  /** The collection's size day by day, oldest first (value_history). */
  history: { date: string; copies: number }[];
  /** The day the first card went in, when known. */
  firstCard?: string;
  /** `createdAt` as a day. */
  decks: { id: number; name: string; status: string; colorIdentity: string; createdAt: string }[];
  /** Oldest first. */
  games: { deckId: number; playedAt: string; result: "win" | "loss" | "draw" }[];
};

export const CARD_STEPS = [100, 250, 500, 1000, 2500, 5000, 7500, 10000, 15000, 20000, 30000, 50000];
export const DECK_STEPS = [1, 5, 10, 20, 30, 50];
export const GAME_STEPS = [1, 10, 25, 50, 100, 250, 500];
export const WIN_STEPS = [1, 10, 25, 50, 100, 250];
const STREAK = 3;
const AHEAD_SHOWN = 6;

const fmt = (n: number) => n.toLocaleString("en-AU");
const COLOURS = [
  ["W", "white"],
  ["U", "blue"],
  ["B", "black"],
  ["R", "red"],
  ["G", "green"],
] as const;
const GROUP_ORDER: MilestoneGroup[] = ["cards", "decks", "games"];

/**
 * Every milestone reached and the next few ahead. `kept` is what was saved before (id to the day it
 * was reached), or null on the very first look: then a milestone with no date in the data was
 * reached some time before, not today. `today` dates the ones first noticed now.
 */
export function milestones(f: MilestoneFacts, kept: Record<string, string> | null, today: string): { reached: Milestone[]; ahead: Ahead[] } {
  const reached: Milestone[] = [];
  const ahead: Ahead[] = [];
  /** Reached when the data says so now, or it was reached before. `derived`: the day the data gives, if it does. */
  const mark = (id: string, group: MilestoneGroup, title: string, now: boolean, derived?: string) => {
    const before = kept !== null && id in kept;
    if (!now && !before) return false;
    reached.push({ id, group, title, at: kept?.[id] || derived || (kept === null || before ? "" : today) });
    return true;
  };

  // Cards: the first one, then round numbers. A line's date is the day the count crossed it.
  if (f.copies > 0 || f.firstCard) mark("first-card", "cards", "Your first card", true, f.firstCard);
  let nextCards: number | undefined;
  for (const n of CARD_STEPS) {
    const i = f.history.findIndex((h) => h.copies >= n);
    const crossed = i > 0 ? f.history[i].date : undefined;
    if (!mark(`cards-${n}`, "cards", `${fmt(n)} cards`, f.copies >= n || i >= 0, crossed)) nextCards ??= n;
  }
  if (nextCards && f.copies > 0) ahead.push({ id: `cards-${nextCards}`, group: "cards", title: `${fmt(nextCards)} cards`, left: `${fmt(nextCards - f.copies)} to go` });

  // Decks: how many, the first one built, and one in every colour.
  const byMade = [...f.decks].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  let nextDecks: number | undefined;
  for (const n of DECK_STEPS) {
    if (!mark(`decks-${n}`, "decks", n === 1 ? "Your first deck" : `${n} decks`, byMade.length >= n, byMade[n - 1]?.createdAt)) nextDecks ??= n;
  }
  if (nextDecks && byMade.length > 0) ahead.push({ id: `decks-${nextDecks}`, group: "decks", title: `${nextDecks} decks`, left: `${nextDecks - byMade.length} to go` });
  mark("deck-built", "decks", "Your first built deck", f.decks.some((d) => d.status === "built"));
  const seen = new Set<string>();
  let everyColour: string | undefined;
  for (const d of byMade) {
    for (const c of d.colorIdentity) seen.add(c);
    if (COLOURS.every(([c]) => seen.has(c))) {
      everyColour = d.createdAt;
      break;
    }
  }
  if (!mark("every-colour", "decks", "A deck in every colour", everyColour !== undefined, everyColour) && byMade.length > 0) {
    const missing = COLOURS.filter(([c]) => !seen.has(c)).map(([, name]) => name);
    ahead.push({ id: "every-colour", group: "decks", title: "A deck in every colour", left: `No ${listWords(missing).replace(/ and (\w+)$/, " or $1")} deck yet` });
  }

  // Games: how many logged, how many won, three wins running, and a first win with each deck.
  const played = f.games;
  const wins = played.filter((g) => g.result === "win");
  let nextGames: number | undefined;
  for (const n of GAME_STEPS) {
    if (!mark(`games-${n}`, "games", n === 1 ? "Your first game logged" : `${n} games logged`, played.length >= n, played[n - 1]?.playedAt)) nextGames ??= n;
  }
  if (nextGames && played.length > 0) ahead.push({ id: `games-${nextGames}`, group: "games", title: `${nextGames} games logged`, left: `${nextGames - played.length} to go` });
  let nextWins: number | undefined;
  for (const n of WIN_STEPS) {
    if (!mark(`wins-${n}`, "games", n === 1 ? "Your first win" : `${n} wins`, wins.length >= n, wins[n - 1]?.playedAt)) nextWins ??= n;
  }
  if (nextWins && played.length > 0) ahead.push({ id: `wins-${nextWins}`, group: "games", title: nextWins === 1 ? "Your first win" : `${nextWins} wins`, left: `${nextWins - wins.length} to go` });
  let run = 0;
  let best = 0;
  let streakOn: string | undefined;
  for (const g of played) {
    run = g.result === "win" ? run + 1 : 0;
    best = Math.max(best, run);
    if (run === STREAK) streakOn ??= g.playedAt;
  }
  if (!mark("streak-3", "games", "Three wins in a row", streakOn !== undefined, streakOn) && wins.length > 0) {
    ahead.push({ id: "streak-3", group: "games", title: "Three wins in a row", left: `Best so far: ${best}` });
  }
  const winless: { deck: MilestoneFacts["decks"][number]; games: number }[] = [];
  for (const d of f.decks) {
    const own = played.filter((g) => g.deckId === d.id);
    const firstWin = own.find((g) => g.result === "win");
    if (!mark(`deck-win-${d.id}`, "games", `First win with ${d.name}`, firstWin !== undefined, firstWin?.playedAt) && own.length > 0) winless.push({ deck: d, games: own.length });
  }
  for (const { deck, games: n } of winless.sort((a, b) => b.games - a.games).slice(0, 2)) {
    ahead.push({ id: `deck-win-${deck.id}`, group: "games", title: `First win with ${deck.name}`, left: `${n} ${n === 1 ? "game" : "games"} so far` });
  }

  return { reached: inOrder(reached), ahead: ahead.slice(0, AHEAD_SHOWN) };
}

const LADDER = /^(cards|decks|games|wins)-(\d+)$/;

/**
 * The list as it's shown: of the round numbers passed before the app kept track, only the biggest
 * of each kind (a collection that arrived 8,000 strong says "5,000 cards", not every step up to it).
 */
export function shownMilestones(reached: readonly Milestone[]): Milestone[] {
  const top = new Map<string, number>();
  for (const m of reached) {
    const step = LADDER.exec(m.id);
    if (step && !m.at) top.set(step[1], Math.max(top.get(step[1]) ?? 0, Number(step[2])));
  }
  return reached.filter((m) => {
    const step = LADDER.exec(m.id);
    return !step || !!m.at || Number(step[2]) === top.get(step[1]);
  });
}

/** Newest first; the ones from before the app kept track last, biggest first within their kind. */
function inOrder(reached: readonly Milestone[]): Milestone[] {
  const order = new Map(reached.map((m, i) => [m.id, i]));
  return [...reached].sort(
    (a, b) => (b.at ? 1 : 0) - (a.at ? 1 : 0) || b.at.localeCompare(a.at) || GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || order.get(b.id)! - order.get(a.id)!,
  );
}

const KEY = "milestones:reached";
const FORMAT = 1;
type Kept = { format: number; version: string; reached: Milestone[] };

function parseKept(raw: string | undefined): Kept | null {
  if (!raw) return null;
  try {
    const k = JSON.parse(raw) as Kept;
    return k.format === FORMAT && Array.isArray(k.reached) ? k : null;
  } catch {
    return null;
  }
}

async function readKept(db: Db): Promise<{ kept: Kept | null; version: string }> {
  const [collection = NO_VERSION, data = NO_VERSION, raw] = await Promise.all([readMeta(db, COLLECTION_VERSION), readMeta(db, DATA_VERSION), readMeta(db, KEY)]);
  return { kept: parseKept(raw), version: `${collection}|${data}` };
}

/**
 * The milestones as last worked out: one small read, for Today. `due` says the cards, decks or games
 * have changed since, so they should be worked out again (after the response: refreshMilestones).
 */
export async function keptMilestones(db: Db): Promise<{ reached: Milestone[]; due: boolean }> {
  const { kept, version } = await readKept(db);
  return { reached: kept?.reached ?? [], due: kept?.version !== version };
}

/** The ones reached in the last `days` days (Today's "Lately"), newest first. */
export function recentMilestones(reached: readonly Milestone[], today: string, days = 7): Milestone[] {
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  return reached.filter((m) => m.at && m.at > since && m.at <= today).sort((a, b) => b.at.localeCompare(a.at));
}

/** What the milestones are worked out from: a few small reads (never `cards` or `printings`). */
export async function milestoneFacts(db: Db, opts: { firstCard?: string } = {}): Promise<MilestoneFacts> {
  const [totals, history, deckRows, gameRows] = await Promise.all([
    wholeCollectionTotals(db),
    db.select({ date: valueHistory.date, copies: valueHistory.copies }).from(valueHistory).orderBy(asc(valueHistory.date)),
    db.select({ id: decks.id, name: decks.name, status: decks.status, colorIdentity: decks.colorIdentity, createdAt: decks.createdAt }).from(decks),
    db.select({ deckId: games.deckId, playedAt: games.playedAt, result: games.result }).from(games).orderBy(asc(games.playedAt), asc(games.id)),
  ]);
  const copies = totals.copies - totals.proxies;
  // The first card's day is read once (it looks at every stack) and kept with the milestones after that.
  let firstCard = opts.firstCard;
  if (!firstCard && copies > 0) {
    const [first] = await db.select({ at: min(collectionItems.addedAt) }).from(collectionItems);
    if (first?.at && !Number.isNaN(Date.parse(first.at))) firstCard = localDay(new Date(first.at));
  }
  return {
    copies,
    history,
    ...(firstCard ? { firstCard } : {}),
    decks: deckRows.map((d) => ({ ...d, createdAt: Number.isNaN(Date.parse(d.createdAt)) ? "" : localDay(new Date(d.createdAt)) })),
    games: gameRows,
  };
}

/**
 * Work the milestones out again and keep them: newly reached ones get today's date when the data
 * has none. Writes `meta` only when something changed (it isn't a table the saved pages watch).
 */
export async function refreshMilestones(db: Db, now = new Date()): Promise<{ reached: Milestone[]; ahead: Ahead[] }> {
  const { kept, version } = await readKept(db);
  const before = kept ? Object.fromEntries(kept.reached.map((m) => [m.id, m.at])) : null;
  const facts = await milestoneFacts(db, { firstCard: before?.["first-card"] || undefined });
  const worked = milestones(facts, before, localDay(now));
  // A first win with a deck that's since been deleted stays, as it was kept.
  const gone = (kept?.reached ?? []).filter((m) => !worked.reached.some((r) => r.id === m.id));
  const result = { reached: gone.length ? inOrder([...worked.reached, ...gone]) : worked.reached, ahead: worked.ahead };
  const value = JSON.stringify({ format: FORMAT, version, reached: result.reached } satisfies Kept);
  if (!kept || kept.version !== version || JSON.stringify(kept.reached) !== JSON.stringify(result.reached)) {
    await db.insert(meta).values({ key: KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  }
  return result;
}
