import { and, count, desc, eq, max, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionEvents, deckCards, decks, deckSnapshots, games, packages, priceAlerts, vibes } from "@/db/schema";
import { aestheticLabel, hasAesthetic } from "@/lib/aesthetic/settings";
import type { BuildSettings } from "@/lib/deck/status";
import { formatDate } from "@/lib/format";
import { keptMilestones, shownMilestones } from "@/lib/milestones";
import { findPage } from "@/lib/nav";

/*
 * What a More sheet says under each entry when there is something live to say ("5 wins of 12",
 * "2 set · 1 went off"). An entry with nothing to say keeps its fixed line (`hint` in src/lib/nav.ts).
 *
 * Asked for when the sheet opens, so it has to be cheap: one batch of counts over small tables, each
 * through an index or over a table of a few rows. Nothing here reads `cards`, `printings` or the
 * collection.
 */

/** { route pattern: line }, such as { "/decks/[id]/games": "5 wins of 12" }. */
export type MenuDetails = Record<string, string>;

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** "5 wins of 12". */
export const recordLine = (played: number, wins: number) => `${wins} ${plural(wins, "win", "wins")} of ${played}`;

/** The lines for the More sheet of the page at `pathname` (an area's, or one deck's). */
export async function menuDetails(db: Db, pathname: string): Promise<MenuDetails> {
  const found = findPage(pathname);
  if (!found) return {};
  const { page, params } = found;
  if (page.scope === "deck") return /^\d+$/.test(params.id ?? "") ? deckDetails(db, Number(params.id)) : {};
  if (page.area === "collection") return collectionDetails(db);
  if (page.area === "decks") return decksDetails(db);
  return {};
}

async function deckDetails(db: Db, deckId: number): Promise<MenuDetails> {
  const [[deck], [record], [history], [proxies]] = await db.batch([
    db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId)),
    db
      .select({ played: count(), wins: sql<number>`coalesce(sum(${games.result} = 'win'), 0)` })
      .from(games)
      .where(eq(games.deckId, deckId)),
    db.select({ n: count(), last: max(deckSnapshots.at) }).from(deckSnapshots).where(eq(deckSnapshots.deckId, deckId)),
    db
      .select({ n: sql<number>`coalesce(sum(${deckCards.quantity}), 0)` })
      .from(deckCards)
      .where(and(eq(deckCards.deckId, deckId), eq(deckCards.acquire, "proxy"))),
  ]);
  if (!deck) return {};
  const out: MenuDetails = {};
  const look = (deck.settings as BuildSettings | null)?.aesthetic;
  if (hasAesthetic(look)) out["/decks/[id]/look"] = aestheticLabel(look);
  if (record?.played) out["/decks/[id]/games"] = recordLine(record.played, Number(record.wins));
  if (history?.n && history.last) out["/decks/[id]/history"] = `${history.n} saved ${plural(history.n, "version", "versions")} · latest ${formatDate(history.last)}`;
  const toProxy = Number(proxies?.n ?? 0);
  if (toProxy) out["/decks/[id]/proxies"] = `${toProxy} marked to proxy`;
  return out;
}

async function collectionDetails(db: Db): Promise<MenuDetails> {
  const [[[alerts], [last]], firsts] = await Promise.all([
    db.batch([
      db.select({ n: count(), fired: count(priceAlerts.firedAt) }).from(priceAlerts),
      db.select({ at: collectionEvents.at }).from(collectionEvents).orderBy(desc(collectionEvents.id)).limit(1),
    ]),
    // The milestones as last worked out: one kept row.
    keptMilestones(db),
  ]);
  const out: MenuDetails = {};
  if (alerts?.n) out["/collection/alerts"] = `${alerts.n} set${alerts.fired ? ` · ${alerts.fired} went off` : ""}`;
  if (last) out["/collection/activity"] = `Last change ${formatDate(last.at)}`;
  const reached = shownMilestones(firsts.reached);
  const latest = reached.find((m) => m.at);
  if (reached.length) out["/collection/milestones"] = `${reached.length} reached${latest ? ` · latest: ${latest.title}` : ""}`;
  return out;
}

async function decksDetails(db: Db): Promise<MenuDetails> {
  const [[pkgs], [saved]] = await db.batch([db.select({ n: count() }).from(packages), db.select({ n: count() }).from(vibes)]);
  const out: MenuDetails = {};
  if (pkgs?.n) out["/decks/packages"] = `${pkgs.n} ${plural(pkgs.n, "package", "packages")}`;
  if (saved?.n) out["/decks/vibes"] = `${saved.n} saved`;
  return out;
}
