import Image from "next/image";
import Link from "next/link";
import { getDb } from "@/db/client";
import { ShareRecap } from "@/components/collection/ShareRecap";
import { DeckToast } from "@/components/deck/DeckRowActions";
import { ChevronIcon } from "@/components/decks/bits";
import { localDay } from "@/lib/collection/reprints";
import { recordLine } from "@/lib/menu-details";
import { formatDate } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { loadRecap, recapChoices, recapEarliest, recapIsEmpty, recapPeriod, recapStats } from "@/lib/recap";
import { getPriceView } from "@/lib/settings";

export const dynamic = "force-dynamic";

const HEADING = "px-1 text-lg font-semibold";
const PANEL = "overflow-hidden rounded-2xl border border-line bg-panel";

/**
 * The recap: a month or a year in cards (?p=2026-12 or ?p=2026; this month when it names none).
 * What came in and the pick of it, what was played and won, the decks started, how the value moved
 * and the milestones reached, with one button to share it as a picture.
 */
export default async function RecapPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const today = localDay(new Date());
  const period = recapPeriod(Array.isArray(sp.p) ? sp.p[0] : sp.p, today);
  const db = await getDb();
  const pv = await getPriceView();
  const [recap, earliest] = await Promise.all([loadRecap(db, period, { prices: !pv.hide }), recapEarliest(db)]);
  const choices = recapChoices(today, earliest);
  const stats = recapStats(recap, pv.hide ? undefined : (usd) => formatMoney(usd, pv) ?? "");
  const empty = recapIsEmpty(recap);

  return (
    <div className="max-w-2xl space-y-5">
      <nav aria-label="Which recap" className="flex flex-wrap gap-2">
        {choices.map((c) => {
          const on = c.key === period.key;
          return (
            <Link
              key={c.key}
              href={`/collection/recap?p=${c.key}`}
              aria-current={on ? "page" : undefined}
              className={`inline-flex min-h-11 items-center rounded-full border px-4 text-sm ${on ? "border-accent bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] font-semibold text-foreground" : "border-line text-muted hover:text-foreground"}`}
            >
              {c.kind === "year" ? `All of ${c.label}` : c.label.split(" ")[0]}
            </Link>
          );
        })}
      </nav>

      <section className={`${PANEL} space-y-4 p-4`} aria-labelledby="recap-h">
        <div>
          <h2 id="recap-h" className="font-[family-name:var(--font-sora)] text-2xl font-bold">
            {period.label}
          </h2>
          <p className="text-sm text-muted">in cards</p>
        </div>
        {empty ? (
          <p className="text-sm text-muted">Nothing was recorded in {period.label}. Cards you add, games you log and decks you start show up here.</p>
        ) : (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
            {stats.map((s) => (
              <div key={s.label}>
                <dd className="font-[family-name:var(--font-sora)] text-2xl font-bold tabular-nums">{s.value}</dd>
                <dt className="text-xs text-muted">{s.label}</dt>
              </div>
            ))}
          </dl>
        )}
      </section>

      {recap.top.length > 0 && (
        <section aria-labelledby="recap-top" className="space-y-2">
          <h2 id="recap-top" className={HEADING}>
            The pick of what came in
          </h2>
          <ul className="grid grid-cols-3 gap-2 sm:grid-cols-6 sm:gap-3">
            {recap.top.map((c) => (
              <li key={c.oracleId}>
                <Link href={`/collection/${c.oracleId}`} className="block space-y-1 hover:opacity-90">
                  <span className="relative block aspect-[488/680] overflow-hidden rounded-[4.5%] bg-skeleton">
                    {c.image && <Image src={c.image} alt="" fill sizes="(min-width: 640px) 12vw, 31vw" className="object-cover" />}
                  </span>
                  <span className="block truncate text-xs">{c.name}</span>
                  {!pv.hide && c.priceUsd != null && <span className="block text-xs text-muted tabular-nums">{formatMoney(c.priceUsd, pv)}</span>}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {recap.games.decks.length > 0 && (
        <section aria-labelledby="recap-table" className="space-y-2">
          <h2 id="recap-table" className={HEADING}>
            At the table
          </h2>
          <ul className={`${PANEL} divide-y divide-line`}>
            {recap.games.decks.map((d) => (
              <li key={d.deckId}>
                <Link href={`/decks/${d.deckId}/games`} className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 hover:bg-(--panel-2)">
                  <span className="min-w-0 truncate font-medium">{d.name}</span>
                  <span className="shrink-0 text-sm text-muted tabular-nums">{recordLine(d.played, d.wins)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {recap.newDecks.length > 0 && (
        <section aria-labelledby="recap-decks" className="space-y-2">
          <h2 id="recap-decks" className={HEADING}>
            Decks you started
          </h2>
          <ul className="flex flex-wrap gap-2">
            {recap.newDecks.map((d) => (
              <li key={d.id}>
                <Link href={`/decks/${d.id}`} className="inline-flex min-h-11 items-center rounded-full border border-line px-4 text-sm hover:border-muted">
                  {d.name}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {recap.firsts.length > 0 && (
        <section aria-labelledby="recap-firsts" className="space-y-2">
          <h2 id="recap-firsts" className={HEADING}>
            Milestones
          </h2>
          <ul className={`${PANEL} divide-y divide-line`}>
            {recap.firsts.map((m) => (
              <li key={m.id} className="flex min-h-12 items-center justify-between gap-3 px-3 py-2">
                <span className="min-w-0 font-medium">{m.title}</span>
                <span className="shrink-0 text-sm text-muted tabular-nums">{formatDate(`${m.at}T12:00:00Z`)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!empty && <ShareRecap period={period.key} label={period.label} />}

      <Link href="/collection/milestones" className="flex min-h-14 items-center gap-3 rounded-2xl border border-line bg-panel px-4 py-2 hover:bg-(--panel-2)">
        <span className="min-w-0 flex-1">
          <span className="block font-medium">Milestones</span>
          <span className="block text-sm text-muted">Firsts and round numbers, as you reach them</span>
        </span>
        <ChevronIcon />
      </Link>
      <DeckToast />
    </div>
  );
}
