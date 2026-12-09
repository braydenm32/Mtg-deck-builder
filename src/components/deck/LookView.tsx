import Image from "next/image";
import Link from "next/link";
import { Badge, money } from "@/components/ui";
import type { LookCard, LookReport, LookStatus } from "@/lib/aesthetic/report";
import { aestheticLabel, STRENGTHS } from "@/lib/aesthetic/settings";
import type { PriceView } from "@/lib/money";
import { DeckToast } from "./DeckRowActions";
import { LookSettings } from "./LookSettings";

/*
 * The deck's Look tab (place: More): build a deck around how its cards look, on top of its theme.
 * The look and how strict to be lead, then the deck's cards: the ones in the look as pictures (this is
 * about art), then what would bring the rest in: a copy you own, or a printing to get. Same panels,
 * rows and badges as the Synergy and Upgrades tabs.
 */

const panel = "min-w-0 rounded-2xl border border-line bg-panel";
/** Rows shown before "Show all". */
const FIRST = 8;

const SECTIONS: { status: Exclude<LookStatus, "in">; title: string; help: string }[] = [
  { status: "swap", title: "You own one in the look", help: "The deck holds another copy. Rebuilding, or freeing the copy from the other deck, puts it in." },
  { status: "get", title: "Comes in the look", help: "A printing in the look exists. Tap a card for every printing and its price." },
  { status: "out", title: "Not printed in this look", help: "Swap these for cards in the look, or keep them: Prefer and Strongly prefer allow a few." },
];

function Thumb({ src }: { src: string | null }) {
  return (
    <span className="relative aspect-[488/680] w-10 shrink-0 overflow-hidden rounded-[4.75%] bg-skeleton">
      {src && <Image src={src} alt="" fill sizes="40px" className="object-cover" />}
    </span>
  );
}

function Row({ c, pv }: { c: LookCard; pv: PriceView }) {
  const price = c.priceUsd !== null && !pv.hide ? money(c.priceUsd, pv) : null;
  return (
    <li>
      <Link href={`/collection/${c.oracleId}`} className="flex min-h-14 min-w-0 items-center gap-3 bg-panel py-2 pl-3 pr-3 hover:bg-background">
        <Thumb src={c.image} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate text-[15px] font-medium">{c.name}</span>
            {c.matched.map((m) => (
              <Badge key={m} tone="accent">
                {m}
              </Badge>
            ))}
          </span>
          <span className="mt-0.5 line-clamp-2 text-xs text-muted">{c.detail}</span>
        </span>
        {price && <span className="shrink-0 text-sm tabular-nums text-muted">{price}</span>}
      </Link>
    </li>
  );
}

function Rows({ rows, pv }: { rows: LookCard[]; pv: PriceView }) {
  const list = (xs: LookCard[]) => (
    <ul className="grid gap-px overflow-hidden rounded-xl border border-line bg-line">
      {xs.map((c) => (
        <Row key={c.oracleId} c={c} pv={pv} />
      ))}
    </ul>
  );
  if (rows.length <= FIRST + 2) return list(rows);
  return (
    <div className="space-y-2">
      {list(rows.slice(0, FIRST))}
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none items-center text-sm font-medium text-accent group-open:hidden">Show all {rows.length}</summary>
        {list(rows.slice(FIRST))}
      </details>
    </div>
  );
}

/** Pictures shown before "Show all": six rows on a phone, three on a laptop. */
const GALLERY_FIRST = 18;

/** The cards in the look, as the pictures they'll be at the table. */
function Gallery({ rows }: { rows: LookCard[] }) {
  if (rows.length <= GALLERY_FIRST + 3) return <Pictures rows={rows} />;
  return (
    <div className="space-y-2">
      <Pictures rows={rows.slice(0, GALLERY_FIRST)} />
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none items-center text-sm font-medium text-accent group-open:hidden">Show all {rows.length}</summary>
        <Pictures rows={rows.slice(GALLERY_FIRST)} />
      </details>
    </div>
  );
}

function Pictures({ rows }: { rows: LookCard[] }) {
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6 [details_&]:mt-2">
      {rows.map((c) => (
        <li key={c.oracleId} className="min-w-0">
          <Link
            href={`/collection/${c.oracleId}`}
            className="relative block aspect-[488/680] overflow-hidden rounded-[4.75%] bg-skeleton shadow-[0_1px_4px_rgb(0_0_0/0.45)] outline-offset-2 transition-transform hover:-translate-y-1 focus-visible:-translate-y-1"
            aria-label={`${c.name}: ${c.matched.join(", ")}, ${c.detail}`}
          >
            {c.image ? (
              <Image src={c.image} alt="" fill sizes="(min-width: 1024px) 160px, (min-width: 640px) 22vw, 30vw" className="object-cover" />
            ) : (
              <span className="absolute inset-x-2 top-2 text-xs font-medium">{c.name}</span>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function LookView({ deckId, report, pv }: { deckId: number; report: LookReport; pv: PriceView }) {
  const { counts, cards } = report;
  const total = cards.length;
  const inLook = cards.filter((c) => c.status === "in");
  const label = aestheticLabel(report.aesthetic);
  const strength = STRENGTHS.find((s) => s.id === report.strength)!;
  return (
    <div className="space-y-4">
      <section className={`${panel} space-y-4 p-4`} aria-labelledby="look-h">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="look-h" className="text-lg font-semibold">
            Look
          </h2>
          {report.aesthetic && (
            <span className="flex flex-wrap gap-1.5">
              <Badge tone="accent">{label}</Badge>
              <Badge tone="muted">{strength.label}</Badge>
            </span>
          )}
        </div>
        {report.aesthetic && total > 0 ? (
          <div className="space-y-2">
            <p className="flex items-baseline gap-2">
              <span className="grad-text text-5xl font-bold leading-none tabular-nums [font-family:var(--font-sora)]">{counts.in}</span>
              <span className="text-muted">of {total} cards in the look</span>
            </p>
            <div role="progressbar" aria-label="Cards in the look" aria-valuenow={counts.in} aria-valuemin={0} aria-valuemax={total} className="flex h-2 w-full overflow-hidden rounded-full bg-skeleton">
              <div className="h-full bg-accent" style={{ width: `${(counts.in / total) * 100}%` }} />
              <div className="h-full bg-[var(--accent-text)]/40" style={{ width: `${(counts.swap / total) * 100}%` }} />
            </div>
            <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted">
              {counts.swap > 0 && (
                <span>
                  <b className="font-semibold text-foreground tabular-nums">{counts.swap}</b> more you own in it
                </span>
              )}
              {counts.get > 0 && (
                <span>
                  <b className="font-semibold text-foreground tabular-nums">{counts.get}</b> come in it
                </span>
              )}
              {counts.out > 0 && (
                <span>
                  <b className="font-semibold text-foreground tabular-nums">{counts.out}</b> don’t
                </span>
              )}
              {report.basics > 0 && <span>Basic lands not counted</span>}
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted">
            Build this deck around how its cards look, on top of its theme: full art, borderless, showcase frames, an artist you love, or what the art shows. The builder uses your
            copies in the look first, and says which printings would bring the rest in.
          </p>
        )}
        {report.outdated && (
          <p className="rounded-xl border border-line bg-[var(--panel-2)] p-3 text-sm text-muted" role="status">
            Your card data is missing some of what looks need (printing looks or art tags), so a fresh download has started. Looks show up once it finishes, in a few minutes.
          </p>
        )}
        <LookSettings
          key={JSON.stringify(report.aesthetic)}
          deckId={deckId}
          current={report.aesthetic}
          owned={report.owned}
          artists={report.artists}
          hasCards={total > 0}
        />
      </section>

      {report.aesthetic && inLook.length > 0 && (
        <section className={`${panel} space-y-3 p-4`} aria-labelledby="look-in-h">
          <h2 id="look-in-h" className="text-lg font-semibold">
            In the look <span className="font-normal tabular-nums text-muted">{inLook.length}</span>
          </h2>
          <Gallery rows={inLook} />
        </section>
      )}

      {report.aesthetic &&
        SECTIONS.map((s) => {
          const rows = cards.filter((c) => c.status === s.status);
          if (!rows.length) return null;
          return (
            <section key={s.status} className={`${panel} space-y-3 p-4`} aria-labelledby={`look-${s.status}-h`}>
              <div className="space-y-1">
                <h2 id={`look-${s.status}-h`} className="text-lg font-semibold">
                  {s.title} <span className="font-normal tabular-nums text-muted">{rows.length}</span>
                </h2>
                <p className="text-sm text-muted">{s.help}</p>
              </div>
              <Rows rows={rows} pv={pv} />
            </section>
          );
        })}
      <DeckToast />
    </div>
  );
}
