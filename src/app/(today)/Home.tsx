import Image from "next/image";
import Link from "next/link";
import { artCrop } from "@/components/deck/slots";
import { ChevronIcon, fmt, plural, SECONDARY, someNames } from "@/components/decks/bits";
import { Badge, ColorPips, Progress } from "@/components/ui";
import type { GameWithDeck } from "@/lib/deck/games";
import type { ReadyCommander } from "@/lib/deck/ready";
import { STATUS_LABEL } from "@/lib/deck/store";
import { formatDate } from "@/lib/format";
import { formatMoney, type PriceView } from "@/lib/money";
import type { Milestone } from "@/lib/milestones";
import type { RecapPeriod } from "@/lib/recap";
import type { ComingUp, Lately, ResumeDeck, ResumeStep, WeekCard, WeekNews } from "@/lib/today/home";

/*
 * Today's sections under "Needs you" (src/lib/today/home.ts): things to look at, not jobs. Each is a
 * heading and one panel, made of the pieces the rest of the app uses.
 */

const HEADING = "text-lg font-semibold";
const PANEL = "overflow-hidden rounded-xl border border-line bg-panel";
const STATUS_TONE = { idea: "muted", building: "muted", built: "ok", retired: "muted" } as const;

/** A card's picture at thumbnail size, in the card's own shape. */
function Thumb({ src, width, sizes }: { src: string | null | undefined; width: string; sizes: string }) {
  return (
    <span className={`relative block aspect-[488/680] shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton ${width}`}>
      {src && <Image src={src} alt="" fill sizes={sizes} className="object-cover" />}
    </span>
  );
}

/* ------------------------- pick up where you left off ------------------------- */

type Deck = ResumeDeck & { commanders: readonly { imageNormal: string | null }[] };

/** The deck you touched last: its commander's art (the deck page's own banner, smaller), where it stands, and the one next step. */
export function Resume({ deck: d, step }: { deck: Deck; step: ResumeStep }) {
  const art = artCrop(d.commanders[0]?.imageNormal);
  const empty = d.progress.total <= d.commanders.length;
  return (
    <section aria-labelledby="resume" className="space-y-3">
      {/* As tall as "Needs you" beside it on a laptop, so the two columns start level. */}
      <h2 id="resume" className={`${HEADING} flex min-h-11 items-center`}>
        Pick up where you left off
      </h2>
      <div className={PANEL}>
        <Link href={`/decks/${d.id}`} className="relative block h-32 bg-skeleton">
          {art && <Image src={art} alt="" fill sizes="(min-width: 1024px) 40vw, 100vw" className="object-cover" />}
          <span className="absolute inset-0 bg-linear-to-t from-panel via-panel/40 to-transparent" />
          <span className="absolute inset-x-0 bottom-0 flex items-center gap-2 px-3 pb-1.5">
            <span className="min-w-0 flex-1 truncate text-lg font-semibold leading-tight [font-family:var(--font-sora)] [text-shadow:0_1px_8px_var(--art-shadow,rgb(0_0_0/0.6))]">{d.name}</span>
            <Badge tone={STATUS_TONE[d.status]} className="bg-panel/80">
              {STATUS_LABEL[d.status]}
            </Badge>
          </span>
        </Link>
        <div className="flex min-h-16 items-center gap-3 p-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            {!empty && <Progress value={d.progress.placed} max={d.progress.of} label={`${d.name}: ${d.progress.placed} of ${d.progress.of} in hand`} />}
            <p className="truncate text-sm text-muted tabular-nums">{step.line}</p>
          </div>
          <Link href={step.href} className={SECONDARY}>
            {step.label}
          </Link>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------ from your boxes ------------------------------ */

/** Today's commander from your boxes: the card, how much of its usual deck you already have free, and a start. */
export function FromYourBoxes({ commander: c }: { commander: ReadyCommander }) {
  return (
    <section aria-labelledby="from-your-boxes" className="space-y-3">
      <h2 id="from-your-boxes" className={HEADING}>
        From your boxes
      </h2>
      <div className={`${PANEL} flex gap-3 p-3`}>
        <Link href={`/collection/${c.oracleId}`} aria-label={c.name}>
          <Thumb src={c.imageNormal ?? c.imageSmall} width="w-24" sizes="96px" />
        </Link>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <p className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate font-medium">{c.name}</span>
            {c.colorIdentity && <ColorPips identity={c.colorIdentity} />}
          </p>
          <p className="text-sm text-muted">
            You own it and haven&rsquo;t built it. <span className="tabular-nums">{c.free}</span> of the {c.top} cards its decks play most are free in your boxes.
          </p>
          <div className="mt-auto flex flex-wrap items-center gap-x-3">
            <Link href={`/decks/new?commander=${encodeURIComponent(c.oracleId)}`} className={SECONDARY}>
              Start a deck
            </Link>
            <Link href="/decks/commanders" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
              More to build
              <ChevronIcon />
            </Link>
          </div>
        </div>
      </div>
      {/* The day's small game, also from your boxes: one line, and nothing to read for it here. */}
      <Link href="/collection/guess" className="inline-flex min-h-11 items-center gap-1 px-1 text-sm text-muted hover:text-foreground">
        Name today&rsquo;s card from its art
        <ChevronIcon />
      </Link>
    </section>
  );
}

/* --------------------------- this week in Commander --------------------------- */

/** A row of card pictures that scrolls sideways on a phone and sits in one line on a laptop. */
function CardStrip({ label, cards, detail }: { label: string; cards: WeekCard[]; detail: (c: WeekCard) => React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="px-3 text-sm font-medium text-muted">{label}</h3>
      <ul className="flex gap-2 overflow-x-auto px-3 pb-1 sm:grid sm:grid-cols-6 sm:overflow-visible">
        {cards.map((c) => (
          <li key={c.oracleId} className="w-[5.5rem] shrink-0 sm:w-auto">
            <Link href={`/collection/${c.oracleId}`} className="block space-y-1 hover:opacity-90">
              <Thumb src={c.image} width="w-full" sizes="(min-width: 640px) 12vw, 88px" />
              <span className="block truncate text-xs">{c.name}</span>
              <span className="flex min-h-5 items-center text-xs text-muted tabular-nums">{detail(c)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** EDHREC's past week: the commanders most decks were built around, and the cards on the rise, marked where you own them. */
export function ThisWeek({ week }: { week: WeekNews }) {
  // Under each picture: "Yours" when you own it, else how many of the week's decks play it.
  const detail = (c: WeekCard) =>
    c.owned ? (
      <Badge tone="ok">Yours</Badge>
    ) : c.decks > 0 ? (
      <>
        {fmt(c.decks)} {plural(c.decks, "deck", "decks")}
      </>
    ) : null;
  return (
    <section aria-labelledby="this-week" className="space-y-3">
      <h2 id="this-week" className={HEADING}>
        This week in Commander
      </h2>
      <div className={`${PANEL} space-y-4 py-3`}>
        {week.commanders.length > 0 && <CardStrip label="Most built commanders" cards={week.commanders} detail={detail} />}
        {week.cards.length > 0 && <CardStrip label="Cards on the rise" cards={week.cards} detail={detail} />}
        <p className="px-3 text-xs text-muted">From EDHREC, {formatDate(week.at)}.</p>
      </div>
    </section>
  );
}

/* --------------------------------- coming up --------------------------------- */

/** The next set: the days to go, and its cards your decks would want. */
export function ComingUpSection({ set: s, children }: { set: ComingUp; /** Each deck with the cards it would take and what they'd replace. */ children?: React.ReactNode }) {
  return (
    <section aria-labelledby="coming-up" className="space-y-3">
      <h2 id="coming-up" className={HEADING}>
        {s.out ? "Just out" : "Coming up"}
      </h2>
      <div className={PANEL}>
        <div className="flex min-h-16 items-center gap-3 p-3">
          {!s.out && (
            <span className="inline-flex h-8 min-w-11 shrink-0 items-center justify-center rounded-lg border border-line px-2 text-sm font-semibold tabular-nums" aria-hidden>
              {fmt(s.daysToGo)}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium leading-snug">{s.name}</p>
            <p className="truncate text-sm text-muted">
              {s.out ? `Out since ${formatDate(s.releasedAt)}` : `${fmt(s.daysToGo)} ${plural(s.daysToGo, "day", "days")} to go · out ${formatDate(s.releasedAt)}`}
            </p>
          </div>
        </div>
        {s.picks.length > 0 && (
          <div className="space-y-2 border-t border-line py-3">
            <p className="px-3 text-sm text-muted">
              {fmt(s.cards)} of its {plural(s.cards, "card", "cards")} would suit your decks
            </p>
            <ul className="flex gap-2 overflow-x-auto px-3 pb-1 sm:grid sm:grid-cols-6 sm:overflow-visible">
              {s.picks.map((p) => (
                <li key={p.oracleId} className="w-[5.5rem] shrink-0 sm:w-auto">
                  <Link href={`/collection/${p.oracleId}`} className="block space-y-1 hover:opacity-90">
                    <Thumb src={p.image} width="w-full" sizes="(min-width: 640px) 12vw, 88px" />
                    <span className="block truncate text-xs">{p.name}</span>
                    <span className="block truncate text-xs text-muted">for {p.deck}</span>
                  </Link>
                </li>
              ))}
            </ul>
            {children && (
              <details className="group px-3">
                <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 text-sm text-muted hover:text-foreground [&::-webkit-details-marker]:hidden">
                  <span className="group-open:hidden">What they&rsquo;d replace</span>
                  <span className="hidden group-open:inline">Hide</span>
                  <ChevronIcon className="rotate-90 group-open:-rotate-90" />
                </summary>
                <div className="pb-1">{children}</div>
              </details>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/* ----------------------------------- lately ----------------------------------- */

const ROW = "flex min-h-16 items-center gap-3 p-3 hover:bg-background";
const RESULT = { win: { label: "Win", tone: "ok", did: "Won" }, loss: { label: "Loss", tone: "danger", did: "Lost" }, draw: { label: "Draw", tone: "muted", did: "Drew" } } as const;

/** The value line as a small chart: the same line and wash as the Stats tab's, with nothing to touch. */
function Sparkline({ points }: { points: { date: string; usd: number }[] }) {
  const W = 120;
  const H = 36;
  const vals = points.map((p) => p.usd);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi - lo < 1) {
    lo -= 1;
    hi += 1;
  }
  const x = (i: number) => (i / (points.length - 1)) * W;
  const y = (v: number) => 2 + (1 - (v - lo) / (hi - lo)) * (H - 4);
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.usd).toFixed(1)}`).join("");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-9 w-24 shrink-0" preserveAspectRatio="none" aria-hidden>
      <path d={`${line}L${W},${H}L0,${H}Z`} fill="var(--accent)" opacity={0.1} />
      <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** What's happened lately: cards in this week, your last game, and what the collection is worth over the month. */
export function LatelySection({
  lately,
  lastGame,
  pv,
  firsts = [],
  recap,
}: {
  lately: Lately;
  lastGame?: GameWithDeck;
  pv: PriceView;
  /** Milestones reached in the last week (src/lib/milestones.ts). */
  firsts?: Milestone[];
  /** The month that just finished, in the first week of the next one. */
  recap?: RecapPeriod;
}) {
  const chart = !pv.hide && lately.value.length >= 2 ? lately.value : null;
  if (!lately.added && !lastGame && !chart && !firsts.length && !recap) return null;
  const first = chart?.[0];
  const last = chart?.[chart.length - 1];
  const change = first && last ? last.usd - first.usd : 0;
  const days = first && last ? Math.max(1, Math.round((Date.parse(last.date) - Date.parse(first.date)) / 86_400_000)) : 0;
  return (
    <section aria-labelledby="lately" className="space-y-3">
      <h2 id="lately" className={HEADING}>
        Lately
      </h2>
      <ul className={`${PANEL} divide-y divide-line`}>
        {firsts.length > 0 && (
          <li>
            <Link href="/collection/milestones" className={ROW}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium leading-snug">{firsts.length === 1 ? firsts[0].title : `${firsts.length} milestones reached`}</p>
                <p className="truncate text-sm text-muted">
                  {firsts.length === 1
                    ? `A milestone, ${formatDate(`${firsts[0].at}T12:00:00Z`)}`
                    : someNames(
                        firsts.map((m) => m.title),
                        firsts.length,
                      )}
                </p>
              </div>
              <ChevronIcon />
            </Link>
          </li>
        )}
        {recap && (
          <li>
            <Link href={`/collection/recap?p=${recap.key}`} className={ROW}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium leading-snug">{recap.label.split(" ")[0]} in cards</p>
                <p className="truncate text-sm text-muted">Your month, to look back on or share</p>
              </div>
              <ChevronIcon />
            </Link>
          </li>
        )}
        {lately.added > 0 && (
          <li>
            <Link href="/collection/activity" className={ROW}>
              <div className="min-w-0 flex-1">
                <p className="font-medium leading-snug tabular-nums">
                  {fmt(lately.added)} {plural(lately.added, "card", "cards")} added this week
                </p>
                {lately.newest.length > 0 && (
                  <p className="truncate text-sm text-muted">
                    {someNames(
                      lately.newest.map((c) => c.name),
                      lately.newest.length,
                    )}
                  </p>
                )}
              </div>
              {lately.newest.length > 0 && (
                <span className="flex shrink-0 gap-1" aria-hidden>
                  {lately.newest.slice(0, 3).map((c) => (
                    <Thumb key={c.oracleId} src={c.image} width="w-7" sizes="28px" />
                  ))}
                </span>
              )}
              <ChevronIcon />
            </Link>
          </li>
        )}
        {lastGame && (
          <li>
            <Link href="/decks/play" className={ROW}>
              <Badge tone={RESULT[lastGame.result].tone} className="w-12 justify-center">
                {RESULT[lastGame.result].label}
              </Badge>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium leading-snug">
                  {RESULT[lastGame.result].did} with {lastGame.deckName}
                </p>
                <p className="truncate text-sm text-muted tabular-nums">
                  {[formatDate(lastGame.playedAt), `${lastGame.players} players`, lastGame.turns ? `${lastGame.turns} ${plural(lastGame.turns, "turn", "turns")}` : null].filter(Boolean).join(" · ")}
                </p>
              </div>
              <ChevronIcon />
            </Link>
          </li>
        )}
        {chart && last && (
          <li>
            <Link href="/collection/value" className={ROW} aria-label={`Collection value ${formatMoney(last.usd, pv)}, ${change >= 0 ? "up" : "down"} ${formatMoney(Math.abs(change), pv)} in ${days} days`}>
              <div className="min-w-0 flex-1">
                <p className="font-medium leading-snug tabular-nums">{formatMoney(last.usd, pv)}</p>
                <p className="truncate text-sm text-muted tabular-nums">
                  {Math.abs(change) < 0.5 ? "Steady" : `${change > 0 ? "Up" : "Down"} ${formatMoney(Math.abs(change), pv)}`} in {fmt(days)} {plural(days, "day", "days")}
                </p>
              </div>
              <Sparkline points={chart} />
              <ChevronIcon />
            </Link>
          </li>
        )}
      </ul>
    </section>
  );
}
