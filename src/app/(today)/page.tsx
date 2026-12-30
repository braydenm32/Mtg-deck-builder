import Image from "next/image";
import { after } from "next/server";
import Link from "next/link";
import { getDb } from "@/db/client";
import { backupDays, backupDue, lastBackup } from "@/lib/backup";
import { CardDataDownload } from "@/components/CardDataDownload";
import { cardDataState, needsRefresh, refreshCardData, type CardDataState } from "@/lib/cards/refresh";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { GiveAllAHome } from "@/components/GiveAllAHome";
import { Badge, money, Progress } from "@/components/ui";
import { openMissCounts, recentBatches, sourceLabel } from "@/lib/collection/import";
import { knownLocations, type Place } from "@/lib/collection/locations";
import { cardsNeedingAHome, type NeedsAHome } from "@/lib/collection/needs-home";
import { wholeCollectionTotals } from "@/lib/collection/summary";
import { todayStats } from "@/lib/collection/stats";
import { sharedCards } from "@/lib/deck/allocate";
import { refreshInBackground } from "@/lib/background";
import { keptMilestones, recentMilestones, refreshMilestones } from "@/lib/milestones";
import { recapJustDone } from "@/lib/recap";
import { listGames, playLines, type PlayLine } from "@/lib/deck/games";
import { keptReady, refreshReady } from "@/lib/deck/ready";
import { listDecks, STATUS_LABEL } from "@/lib/deck/store";
import { formatDate, formatDateTime } from "@/lib/format";
import { getPriceView, getSettings } from "@/lib/settings";
import { BOX_PICKS, comingUp, homeShows, lately, pickOfDay, readWeek, refreshWeek, resumeDeck, resumeStep, today, weekDue, type HomeSection } from "@/lib/today/home";
import { alertLine, listAlerts } from "@/lib/prices/alerts";
import { priceState, pricesDue, readMovers, refreshPrices } from "@/lib/prices/daily";
import { changeLabel, FORMAT, NEW_CARDS, NEW_SET, newsToShow, readTodayNews, refreshNewCards, type DeckPicks, type FormatNews } from "@/lib/today/news";
import { DismissNews } from "./DismissNews";
import { ComingUpSection, FromYourBoxes, LatelySection, Resume, ThisWeek } from "./Home";

export const dynamic = "force-dynamic";

/*
 * Today: "what needs me?" in one glance, then onward (docs/design/1-usage-audit.md §4), and under
 * that a home screen: your last deck, a commander from your boxes, the week in Commander, the next
 * set and what's happened lately (src/lib/today/home.ts). "Needs you" stays the only list of jobs.
 * Every number comes from a library function; this page only decides what to show and in what order.
 */

const DAY = 86_400_000;
/** The card data counts as stale after this many days (3-numbers-audit.md, Part A, "Card data from"). */
const STALE_DAYS = 14;
/** The last import stays on Today this long (3-numbers-audit.md, Part B, "1. Today"). */
const IMPORT_DAYS = 7;
/** Decks shown on Today; the rest are a tap away on Decks. */
const DECKS_SHOWN = 3;
/** Decks with cards still to get, shown under Needs you, closest to done first. */
const DECK_NEEDS = 2;
/** A card's week has to move your collection by this much (US$) to get a line on Today. */
const MOVER_LINE_USD = 5;

type Tone = "warn" | "accent" | "ok" | "plain";

const fmt = (n: number) => n.toLocaleString("en-AU");
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** "A, B and C". */
function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** "A, B and 4 more", naming the first two of `total`. */
function someNames(names: string[], total: number): string {
  const shown = names.slice(0, 2);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : joinAnd(shown);
}

export default async function Today() {
  const db = await getDb();
  // Everything the page shows, asked for together (the settings and bookkeeping in one read of
  // `meta`, see readMeta): it used to be one round of reads to decide what to show, then the rest.
  // Which of the home sections are on (Settings): read with the rest of `meta`, and the two sections
  // that need reads of their own start as soon as it's known, alongside everything else.
  const settings = getSettings(db);
  const whenOn = <T,>(key: HomeSection, read: () => Promise<T>) => settings.then((st) => (homeShows(st.today, key) ? read() : undefined));
  const [stats, cardState, prices, decks, shared, homeless, collection, batches, pv, movers, alerts, backup, news, played, { today: choice }, ready, week, firsts, recent, lastGames] = await Promise.all([
    todayStats(db),
    cardDataState(db),
    priceState(db),
    listDecks(db),
    sharedCards(db),
    cardsNeedingAHome(db),
    wholeCollectionTotals(db),
    recentBatches(db, 1),
    getPriceView(),
    readMovers(db),
    listAlerts(db, { fired: true }),
    lastBackup(db),
    // Read with the rest of `meta`: no query of its own (src/lib/today/news.ts).
    readTodayNews(db),
    // Each played deck's record, for its tile: one small grouped read.
    playLines(db),
    settings,
    // Kept rows, read with the rest of `meta`: the commanders ready to build, EDHREC's week, and the milestones reached.
    keptReady(db),
    readWeek(db),
    keptMilestones(db),
    whenOn("lately", () => lately(db)),
    whenOn("lately", () => listGames(db, { limit: 1 })),
  ]);
  const noCardData = stats.cards === 0;
  // Card data older than a week refreshes itself in the background (new sets, prices). The very
  // first download is started by the page itself (CardDataDownload auto), so it can show progress.
  if (!noCardData && needsRefresh(cardState)) after(() => refreshCardData(db));
  // Between downloads, the prices of the cards you own are checked once a day, also in the background.
  else if (!noCardData && stats.hasCopies && pricesDue(prices)) after(() => refreshPrices(db));

  // IN-APP 3: until there's a collection, Today shows only the first step. Anyone with a single
  // copy (proxies included) gets the full page.
  // Cards came in since the new-cards row was last worked out: work it out after the page has gone.
  if (stats.hasCopies && news.collectionVersion && news.collectionVersion !== news.newCards?.basedOn) after(() => refreshNewCards(db, news.collectionVersion));

  if (!stats.hasCopies) return <FirstRun noCardData={noCardData} cardState={cardState} deckCount={decks.length} />;
  const now = Date.now();
  const on = (key: HomeSection) => homeShows(choice, key);
  const day = today(new Date(now));
  // The next set, from the news the nightly card check keeps: under "Coming up" rather than "Needs you".
  const nextSet = on("comingUp") ? comingUp(news.newSet, day) : undefined;
  // The kept rows are brought up to date after the page has gone: it never waits on them, or on EDHREC.
  if (on("boxes") && ready.due) refreshReady(db);
  if (on("week") && weekDue(week, news.collectionVersion, now)) refreshInBackground("today:week", () => refreshWeek(db, news.collectionVersion));
  // Milestones are worked out again once the cards, decks or games have changed; "Lately" shows the week's.
  if (on("lately") && firsts.due) refreshInBackground("milestones", () => refreshMilestones(db));

  /* ---------- Needs you, in the order you'd do them: cards in, then plan, then build ---------- */

  const lastImport = batches[0];
  const importFresh = lastImport && !lastImport.undoneAt && now - Date.parse(lastImport.createdAt) <= IMPORT_DAYS * DAY;
  const importLabel = lastImport ? (lastImport.filename ?? sourceLabel(lastImport.source)) : "";
  // Rows still open: ones you've added another way or marked "not mine" don't need you. Asked
  // together with the places cards could move to, so the page waits on one more round, not two.
  const [misses, places] = await Promise.all([
    importFresh ? openMissCounts(db, [lastImport.id]) : undefined,
    homeless.copies > 0 ? knownLocations(db) : undefined,
  ]);
  const importOpen = importFresh ? (misses?.get(lastImport.id) ?? 0) : 0;

  const toDecide = shared.filter((s) => !s.settled);
  const decideDecks = [...new Set(toDecide.flatMap((s) => s.decks.map((d) => d.deckName)))];

  const active = decks.filter((d) => d.status !== "retired");
  const toGet = decks
    .filter((d) => d.status === "building" && d.toAcquire > 0 && d.progress.placed < d.progress.of)
    .sort((a, b) => b.progress.placed / b.progress.of - a.progress.placed / a.progress.of)
    .slice(0, DECK_NEEDS);

  const staleDays = stats.lastSync ? Math.floor((now - Date.parse(stats.lastSync)) / DAY) : 0;

  const needs: React.ReactNode[] = [];
  if (noCardData) {
    needs.push(
      <NeedRow key="data" chip="!" tone="warn" title="The card data isn’t downloaded yet" detail={<CardDataDownload initial={cardState} auto />} />,
    );
  }
  if (importFresh && importOpen > 0) {
    needs.push(
      <NeedRow
        key="import"
        chip={fmt(importOpen)}
        tone="warn"
        title={`${plural(importOpen, "row", "rows")} from your last import need you`}
        detail={`${importLabel} · ${fmt(lastImport.matchedCount)} of ${fmt(lastImport.rowCount)} matched`}
        action={{ label: "Review", href: `/import/${lastImport.id}` }}
      />,
    );
  }
  if (alerts.length > 0) {
    const a = alerts[0];
    const price = (usd: number | null) => money(usd, { ...pv, hide: false }) ?? "";
    needs.push(
      <NeedRow
        key="alerts"
        chip={fmt(alerts.length)}
        tone="accent"
        title={alerts.length === 1 ? alertLine(a, price(a.firedUsd)) : `${alerts.length} price alerts went off`}
        detail={alerts.length === 1 ? `Your line was ${price(a.usd)} · ${a.label}` : someNames(alerts.map((x) => x.name), alerts.length)}
        action={{ label: "See", href: "/collection/alerts" }}
      />,
    );
  }
  if (homeless.copies > 0) needs.push(<HomeRow key="home" homeless={homeless} places={places ?? []} />);
  if (toDecide.length > 0) {
    needs.push(
      <NeedRow
        key="shared"
        chip={fmt(toDecide.length)}
        tone="accent"
        title={`shared ${plural(toDecide.length, "card", "cards")} to decide`}
        detail={`${someNames(toDecide.map((s) => s.name), toDecide.length)} · wanted by ${joinAnd(decideDecks)}`}
        action={{ label: "Decide", href: "/decks/shared" }}
      />,
    );
  }
  for (const d of toGet) {
    const cost = money(d.costToFinish, pv);
    needs.push(
      <NeedRow
        key={`deck-${d.id}`}
        chip={fmt(d.toAcquire)}
        tone="plain"
        title={`${plural(d.toAcquire, "card", "cards")} to get for ${d.name}`}
        detail={cost ? `About ${cost} to finish, at the cheapest printings` : "Buy or proxy them from the deck’s Missing list"}
        action={{ label: "See list", href: `/decks/${d.id}/missing` }}
      />,
    );
  }
  // News for your decks: one quiet row each, gone once dismissed (src/lib/today/news.ts).
  const shown = newsToShow(news, now);
  if (shown.format) needs.push(<FormatRow key="format" news={shown.format} />);
  if (shown.newCards) {
    const n = shown.newCards;
    const one = n.decks.length === 1 ? n.decks[0] : undefined;
    needs.push(
      <NewsRow
        key="new-cards"
        newsKey={NEW_CARDS}
        chip={fmt(n.cards)}
        tone="accent"
        title={`Your new cards would improve ${one ? one.name : `${n.decks.length} decks`}`}
        detail={firstPick(n.decks)}
      >
        <PickList decks={n.decks} deckLink="suggestions" />
      </NewsRow>,
    );
  }
  // A new set's cards sit under "Coming up" when that section shows it; with the section off, here as before.
  if (shown.newSet?.set && !nextSet) {
    const n = shown.newSet;
    const set = n.set!;
    const out = set.releasedAt && set.releasedAt > new Date(now).toISOString().slice(0, 10) ? ` · out ${formatDate(set.releasedAt)}` : "";
    needs.push(
      <NewsRow
        key="new-set"
        newsKey={NEW_SET}
        chip={fmt(n.cards)}
        tone="plain"
        title={`${set.name}: ${n.cards} ${plural(n.cards, "card", "cards")} for your decks`}
        detail={`${someNames(
          n.decks.map((d) => `${d.picks.length} for ${d.name}`),
          n.decks.length,
        )}${out}`}
      >
        <PickList decks={n.decks} cardLinks />
      </NewsRow>,
    );
  }
  if (!noCardData && staleDays > STALE_DAYS) {
    needs.push(
      <NeedRow
        key="stale"
        chip="!"
        tone="warn"
        title={`Card data is ${staleDays} days old`}
        detail={<CardDataDownload initial={cardState} label="Update card data" />}
      />,
    );
  }
  // One calm row when there's no recent copy of the collection anywhere but here.
  if (backupDue(backup, now)) {
    needs.push(
      <NeedRow
        key="backup"
        chip="↓"
        tone="plain"
        title={backup ? `No backup for ${backupDays(backup.at, now)} days` : "No backup yet"}
        detail="Keep a copy safe"
        action={{ label: "Back up", href: "/settings#data" }}
      />,
    );
  }
  if (importFresh && importOpen === 0) {
    needs.push(
      <NeedRow
        key="imported"
        chip={<CheckIcon />}
        tone="ok"
        title={`Last import matched ${fmt(lastImport.matchedCount)} of ${fmt(lastImport.rowCount)}`}
        detail={`${importLabel} · ${formatDateTime(lastImport.createdAt)}`}
        href={`/import/${lastImport.id}`}
      />,
    );
  }

  /* ---------- the collection, as one quiet line (R1 · R2 · R3) ---------- */
  // Same function and wording as the Collection page, so the two lines always agree.
  const price = money(collection.value, pv);
  const value = price && collection.estimated + collection.unpriced > 0 && !price.startsWith("≈") ? `≈ ${price}` : price;
  /* ---------- the home sections: things to look at, none of them a job ---------- */
  const resume = on("resume") ? resumeDeck(active, played) : undefined;
  // A commander you own that leads none of your decks, ideas included: a different one each day.
  const leading = new Set(active.flatMap((d) => d.commanders.map((c) => c.oracleId)));
  const boxPick = on("boxes") ? pickOfDay(ready.list.filter((c) => !leading.has(c.oracleId)).slice(0, BOX_PICKS), day) : undefined;
  const thisWeek = on("week") && week && week.commanders.length + week.cards.length > 0 ? week : undefined;
  // The deck above has its own panel, so the tiles show the next ones.
  const shownDecks = active.filter((d) => d.id !== resume?.id).slice(0, DECKS_SHOWN);
  // The week's biggest mover, when it's worth a mention and the check is recent.
  const top = movers && now - Date.parse(movers.at) < 3 * DAY ? [...movers.up, ...movers.down].sort((a, b) => Math.abs(b.change) - Math.abs(a.change))[0] : undefined;
  const topLine = top && Math.abs(top.change) >= MOVER_LINE_USD ? money(Math.abs(top.change), pv) : null;

  return (
    <>
      <DeckToast />
      {/* A phone reads straight down: jobs, then your own things, then the wider game. A laptop puts
          the wider game under the jobs, and your own things beside both. */}
      <div className="space-y-8 lg:grid lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:grid-rows-[auto_1fr] lg:items-start lg:gap-8 lg:space-y-0">
        <section aria-labelledby="needs-you" className="space-y-3 lg:col-start-1 lg:row-start-1">
          <h2 id="needs-you" className="flex min-h-11 items-center text-lg font-semibold">
            Needs you
          </h2>
          {needs.length > 0 ? (
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">{needs}</ul>
          ) : (
            <p className="flex min-h-14 items-center gap-3 rounded-xl border border-line bg-panel px-4 text-sm text-muted">
              <Chip tone="ok">
                <CheckIcon />
              </Chip>
              Nothing needs you right now.
            </p>
          )}
        </section>

        <div className="space-y-8 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          {resume && <Resume deck={resume} step={resumeStep(resume, played.get(resume.id), formatDate)} />}

          <div className="space-y-4">
            <section aria-labelledby="your-decks" className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <h2 id="your-decks" className="text-lg font-semibold">
                  Your decks
                </h2>
                <Link
                  href="/decks/new"
                  className="inline-flex min-h-11 items-center rounded-lg bg-accent px-4 text-sm font-semibold text-accent-fg hover:opacity-90"
                >
                  New deck
                </Link>
              </div>
              {active.length === 0 ? (
                <p className="rounded-xl border border-line bg-panel p-4 text-sm text-muted">
                  No decks yet. Pick a commander you own and a theme, and the builder fills the 99 from your cards first.
                </p>
              ) : (
                shownDecks.length > 0 && (
                  <ul className="space-y-2">
                    {shownDecks.map((d) => (
                      <li key={d.id}>
                        <DeckTile deck={d} played={played.get(d.id)} />
                      </li>
                    ))}
                  </ul>
                )
              )}
              {/* When there are decks this page doesn't show (the one above has its own panel). */}
              {decks.length > shownDecks.length + (resume ? 1 : 0) && (
                <Link href="/decks" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
                  All {fmt(decks.length)} decks
                  <ChevronIcon />
                </Link>
              )}
            </section>

            <Link
              href="/collection"
              className="flex min-h-11 items-center gap-1 text-sm text-muted tabular-nums hover:text-foreground"
              aria-label={`Collection: ${fmt(collection.copies)} ${plural(collection.copies, "card", "cards")}, ${fmt(collection.unique)} unique${value ? `, worth ${value}` : ""}`}
            >
              <span>
                {fmt(collection.copies)} {plural(collection.copies, "card", "cards")}
                {collection.proxies ? ` · ${fmt(collection.proxies)} ${plural(collection.proxies, "proxy", "proxies")}` : ""} · {fmt(collection.unique)} unique
                {value ? ` · ${value}` : ""}
              </span>
              <ChevronIcon />
            </Link>
            {top && topLine && (
              <Link href="/collection/value" className="-mt-3 flex min-h-11 items-center gap-1 text-sm text-muted tabular-nums hover:text-foreground">
                <span className="truncate">
                  {top.copies > 1 ? `${top.copies}× ` : ""}
                  {top.name} {top.change > 0 ? "up" : "down"} {topLine} this week
                </span>
                <ChevronIcon />
              </Link>
            )}
          </div>

          {boxPick && <FromYourBoxes commander={boxPick} />}
          {recent && <LatelySection lately={recent} lastGame={lastGames?.[0]} pv={pv} firsts={recentMilestones(firsts.reached, day)} recap={recapJustDone(day)} />}
        </div>

        {(thisWeek || nextSet) && (
          <div className="space-y-8 lg:col-start-1 lg:row-start-2">
            {thisWeek && <ThisWeek week={thisWeek} />}
            {nextSet && <ComingUpSection set={nextSet}>{news.newSet?.decks.length ? <PickList decks={news.newSet.decks} cardLinks /> : null}</ComingUpSection>}
          </div>
        )}
      </div>
    </>
  );
}

/* ================================ pieces ================================ */

const CHIP_TONES: Record<Tone, string> = {
  warn: "bg-warn-bg text-warn",
  accent: "bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-accent",
  ok: "bg-ok-bg text-ok",
  plain: "border border-line text-foreground",
};

/** A status chip: the count (or a mark) that says at a glance what kind of thing needs you. */
function Chip({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span
      className={`inline-flex h-8 min-w-11 shrink-0 items-center justify-center rounded-lg px-2 text-sm font-semibold tabular-nums ${CHIP_TONES[tone]}`}
    >
      {children}
    </span>
  );
}

const SECONDARY =
  "inline-flex min-h-11 shrink-0 items-center rounded-lg border border-line px-3.5 text-sm font-medium hover:bg-background";

/** One thing that needs you: a chip, a short line, and one tap. */
function NeedRow({
  chip,
  tone,
  title,
  detail,
  action,
  href,
}: {
  chip: React.ReactNode;
  tone: Tone;
  title: string;
  detail: React.ReactNode;
  /** A button on the right. */
  action?: { label: string; href: string };
  /** Or the whole row is the link (for things that are done and just for reference). */
  href?: string;
}) {
  const body = (
    <>
      <Chip tone={tone}>{chip}</Chip>
      <div className="min-w-0 flex-1">
        <p className="font-medium leading-snug">{title}</p>
        <p className={`text-sm text-muted ${action || href ? "truncate" : ""}`}>{detail}</p>
      </div>
    </>
  );
  if (href) {
    return (
      <li>
        <Link href={href} className="flex min-h-16 items-center gap-3 p-3 hover:bg-background">
          {body}
          <ChevronIcon />
        </Link>
      </li>
    );
  }
  return (
    <li className="flex min-h-16 items-center gap-3 p-3">
      {body}
      {action && (
        <Link href={action.href} className={SECONDARY}>
          {action.label}
        </Link>
      )}
    </li>
  );
}

/** "Mosswort Bridge for Rogue’s Passage in Korvold". */
function firstPick(decks: DeckPicks[]): string {
  const d = decks[0];
  const p = d?.picks[0];
  if (!p) return "";
  const more = decks.reduce((n, x) => n + x.picks.length, 0) - 1;
  return `${p.name} for ${p.out} in ${d.name}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * One piece of news for your decks: a chip and a line, opening to what's behind it, with Dismiss.
 * The same folding row as the cards that need a home.
 */
function NewsRow({ newsKey, chip, tone, title, detail, children }: { newsKey: string; chip: React.ReactNode; tone: Tone; title: string; detail: string; children: React.ReactNode }) {
  return (
    <li>
      <details className="group">
        <summary className="flex min-h-16 cursor-pointer list-none items-center gap-3 p-3 [&::-webkit-details-marker]:hidden">
          <Chip tone={tone}>{chip}</Chip>
          <div className="min-w-0 flex-1">
            <p className="font-medium leading-snug">{title}</p>
            <p className="truncate text-sm text-muted">{detail}</p>
          </div>
          <span className={SECONDARY} aria-hidden="true">
            <span className="group-open:hidden">See</span>
            <span className="hidden group-open:inline">Hide</span>
          </span>
        </summary>
        <div className="space-y-2 px-3 pb-2">
          {children}
          <div className="flex justify-end">
            <DismissNews newsKey={newsKey} />
          </div>
        </div>
      </details>
    </li>
  );
}

/** Each deck with the cards it would take and what they'd replace. */
function PickList({ decks, deckLink, cardLinks }: { decks: DeckPicks[]; deckLink?: "suggestions"; cardLinks?: boolean }) {
  return (
    <ul className="space-y-2">
      {decks.map((d) => (
        <li key={d.id} className="rounded-lg border border-line">
          <Link href={`/decks/${d.id}${deckLink ? `/${deckLink}` : ""}`} className="flex min-h-11 items-center justify-between gap-2 px-3 hover:bg-background">
            <span className="min-w-0 truncate text-sm font-medium">{d.name}</span>
            <span className="flex shrink-0 items-center gap-1 text-sm text-muted">
              {deckLink ? "Upgrades" : "Deck"}
              <ChevronIcon />
            </span>
          </Link>
          <ul className="divide-y divide-line border-t border-line">
            {d.picks.map((p) => {
              const body = (
                <>
                  <span className="max-w-[60%] shrink-0 truncate">{p.name}</span>
                  <span className="min-w-0 truncate text-right text-muted">for {p.out}</span>
                </>
              );
              return (
                <li key={p.oracleId} className="text-sm">
                  {cardLinks ? (
                    <Link href={`/collection/${p.oracleId}`} className="flex min-h-11 items-center justify-between gap-3 px-3 hover:bg-background">
                      {body}
                    </Link>
                  ) : (
                    <span className="flex min-h-11 items-center justify-between gap-3 px-3">{body}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}

/** A banned list or Game Changer change that touches your cards or decks. */
function FormatRow({ news }: { news: FormatNews }) {
  const touched = new Set([...news.owned.map((o) => o.oracleId), ...news.changes.filter((c) => news.decks.some((d) => d.cards.includes(c.name))).map((c) => c.oracleId)]);
  const changes = news.changes.filter((c) => touched.has(c.oracleId));
  const over = news.decks.filter((d) => d.over);
  const title = changes.length === 1 ? `${changes[0].name} is ${changeLabel(changes[0])}` : `${changes.length} format changes touch your cards`;
  const detail = over.length
    ? `${over[0].name} is over its Game Changer limit (${over[0].over!.count} of ${over[0].over!.limit})`
    : news.decks.length
      ? `In ${someNames(
          news.decks.map((d) => d.name),
          news.decks.length,
        )}`
      : `You own ${plural(news.owned.length, "it", "them")}`;
  const owned = new Set(news.owned.map((o) => o.oracleId));
  return (
    <NewsRow newsKey={FORMAT} chip={over.length ? "!" : fmt(changes.length)} tone={over.length ? "warn" : "plain"} title={title} detail={detail}>
      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {changes.map((c) => (
          <li key={c.oracleId}>
            <Link href={`/collection/${c.oracleId}`} className="flex min-h-11 items-center justify-between gap-3 px-3 hover:bg-background">
              <span className="min-w-0 truncate">
                {c.name} <span className="text-muted">{changeLabel(c)}</span>
              </span>
              {owned.has(c.oracleId) && <Badge tone="muted">Yours</Badge>}
            </Link>
          </li>
        ))}
      </ul>
      {news.decks.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line text-sm">
          {news.decks.map((d) => (
            <li key={d.id}>
              <Link href={`/decks/${d.id}`} className="flex min-h-11 items-center justify-between gap-3 px-3 hover:bg-background">
                <span className="max-w-[55%] shrink-0 truncate font-medium">{d.name}</span>
                <span className="min-w-0 truncate text-right text-muted">{d.over ? `${d.over.count} Game Changers, limit ${d.over.limit}` : d.cards.join(", ")}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </NewsRow>
  );
}

/**
 * Cards with no box or binder. The one tap opens the list of which cards they are, each linking to
 * its card page (where each stack can move on its own), and a button that puts them all in one place.
 */
function HomeRow({ homeless, places }: { homeless: NeedsAHome; places: Place[] }) {
  return (
    <li>
      <details className="group">
        <summary className="flex min-h-16 cursor-pointer list-none items-center gap-3 p-3 [&::-webkit-details-marker]:hidden">
          <Chip tone="warn">{fmt(homeless.copies)}</Chip>
          <div className="min-w-0 flex-1">
            <p className="font-medium leading-snug">{plural(homeless.copies, "card needs", "cards need")} a home</p>
            <p className="truncate text-sm text-muted">
              {someNames(
                homeless.cards.map((c) => c.name),
                homeless.cardCount,
              )}
            </p>
          </div>
          <span className={SECONDARY} aria-hidden="true">
            <span className="group-open:hidden">See them</span>
            <span className="hidden group-open:inline">Hide</span>
          </span>
        </summary>
        <div className="space-y-1 px-3 pb-3">
          <p className="text-sm text-muted">Added without a box, binder or list.</p>
          <ul className="grid gap-1 sm:grid-cols-2">
            {homeless.cards.map((c) => (
              <li key={c.oracleId}>
                <Link href={`/collection/${c.oracleId}`} className="flex min-h-11 items-center gap-3 rounded-lg px-1 hover:bg-background">
                  <span className="relative aspect-[488/680] w-7 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
                    {c.imageSmall && <Image src={c.imageSmall} alt="" fill sizes="28px" className="object-cover" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">{c.name}</span>
                  {c.copies > 1 && <span className="text-sm text-muted tabular-nums">×{c.copies}</span>}
                </Link>
              </li>
            ))}
          </ul>
          {homeless.cardCount > homeless.cards.length && (
            <p className="text-sm text-muted">and {fmt(homeless.cardCount - homeless.cards.length)} more</p>
          )}
          <GiveAllAHome copies={homeless.copies} places={places} />
        </div>
      </details>
    </li>
  );
}

type DeckSummary = Awaited<ReturnType<typeof listDecks>>[number];

const STATUS_TONE = { idea: "muted", building: "muted", built: "ok", retired: "muted" } as const;

function DeckTile({ deck: d, played }: { deck: DeckSummary; played?: PlayLine }) {
  const cmd = d.commanders[0];
  return (
    <Link href={`/decks/${d.id}`} className="flex min-w-0 items-center gap-3 rounded-xl border border-line bg-panel p-3 hover:border-accent">
      <span className="relative aspect-[488/680] w-11 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
        {cmd?.imageSmall && <Image src={cmd.imageSmall} alt="" fill sizes="44px" className="object-cover" />}
      </span>
      <span className="min-w-0 flex-1 space-y-1.5">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-medium">{d.name}</span>
          <Badge tone={STATUS_TONE[d.status]}>{STATUS_LABEL[d.status]}</Badge>
        </span>
        {/* As on My decks: an idea with only its commander has nothing to measure yet. */}
        {d.progress.total <= d.commanders.length ? (
          <span className="block text-xs text-muted">Nothing picked yet</span>
        ) : (
          <>
            <Progress value={d.progress.placed} max={d.progress.of} label={`${d.name}: ${d.progress.placed} of ${d.progress.of} in hand`} />
            <span className="block text-xs text-muted tabular-nums">
              {d.progress.placed} of {d.progress.of} in hand
              {played ? ` · ${played.wins} ${plural(played.wins, "win", "wins")} of ${played.played}` : ""}
            </span>
          </>
        )}
      </span>
    </Link>
  );
}

/* ================================ first run ================================ */

/**
 * IN-APP 3: a new user sees only the first step. Every choice leads somewhere that works, and the
 * menu stays, so nobody is stuck here.
 */
function FirstRun({ noCardData, cardState, deckCount }: { noCardData: boolean; cardState: CardDataState; deckCount: number }) {
  return (
    <section aria-labelledby="first-step" className="max-w-2xl space-y-5">
      {noCardData && (
        <div className="flex items-start gap-3 rounded-xl border border-line bg-panel p-4">
          <Chip tone="warn">1</Chip>
          <div className="min-w-0 space-y-1">
            <p className="font-medium">First, download the card data</p>
            <p className="text-sm text-muted">
              MTG Deck Tutor matches your cards against Scryfall’s card list, which the app downloads once and then keeps up to date by itself every week.
            </p>
            <div className="pt-1">
              <CardDataDownload initial={cardState} auto />
            </div>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <p className="text-sm font-medium text-accent">{noCardData ? "Then" : "First step"}</p>
        <h2 id="first-step" className="text-2xl font-semibold">
          Add the cards you own
        </h2>
        <p className="text-muted">
          MTG Deck Tutor builds Commander decks from your own cards, so it starts with your collection. Once your cards are in, this page shows what needs you.
        </p>
      </div>

      <ul className="grid gap-3 sm:grid-cols-3">
        <li>
          <Link href="/import" className="flex h-full flex-col gap-3 rounded-xl border border-line bg-panel p-4 hover:border-accent">
            <span className="space-y-1">
              <span className="block font-semibold">Import a file</span>
              <span className="block text-sm text-muted">
                A CSV from Mythic Tools, ManaBox, Moxfield, Archidekt, Deckbox, TCGplayer, Delver Lens or Dragon Shield. Importing again later updates your cards
                instead of adding them twice.
              </span>
            </span>
            <span className="mt-auto inline-flex min-h-11 items-center justify-center rounded-lg bg-accent px-4 text-sm font-semibold text-accent-fg">
              Import a file
            </span>
          </Link>
        </li>
        <li>
          <Link href="/collection/add" className="flex h-full flex-col gap-3 rounded-xl border border-line bg-panel p-4 hover:border-accent">
            <span className="space-y-1">
              <span className="block font-semibold">Type a name</span>
              <span className="block text-sm text-muted">Search for a card, pick the printing you have, and add it. Good for a handful of cards.</span>
            </span>
            <span className="mt-auto inline-flex min-h-11 items-center justify-center rounded-lg border border-line px-4 text-sm font-medium">Type a name</span>
          </Link>
        </li>
        <li>
          <Link href="/scan" className="flex h-full flex-col gap-3 rounded-xl border border-line bg-panel p-4 hover:border-accent">
            <span className="space-y-1">
              <span className="block font-semibold">Scan with your phone</span>
              <span className="block text-sm text-muted">Hold each card under the camera and it’s added once it’s read. Best for a stack of new cards.</span>
            </span>
            <span className="mt-auto inline-flex min-h-11 items-center justify-center rounded-lg border border-line px-4 text-sm font-medium">Scan cards</span>
          </Link>
        </li>
      </ul>

      {deckCount > 0 ? (
        <Link href="/decks" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
          Your {plural(deckCount, "deck is", `${fmt(deckCount)} decks are`)} on the Decks page
          <ChevronIcon />
        </Link>
      ) : (
        <Link href="/decks/commanders" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
          Not ready yet? Look for a commander first
          <ChevronIcon />
        </Link>
      )}
    </section>
  );
}

/* ================================ icons ================================ */

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label="Done">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-muted">
      <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
    </svg>
  );
}

