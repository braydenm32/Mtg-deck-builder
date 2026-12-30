import { Badge } from "@/components/ui";
import { winsOf, type GameSummary, type TableStats } from "@/lib/deck/table";

/*
 * What a game's table says (src/lib/deck/table.ts), drawn two ways: the after-game summary (where
 * everyone finished and the commander damage dealt), shown when the life counter logs a game and
 * again from the game log; and, over many games, how you do from each seat and against each
 * commander. No state and no server code: the life counter, the game log and the pages all use them.
 */

export function GameSummaryView({ summary }: { summary: GameSummary }) {
  return (
    <div className="space-y-3">
      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line" aria-label="Where everyone finished">
        {summary.rows.map((r, i) => (
          <li key={i} className={`flex min-h-12 items-center gap-3 px-3 py-2 ${r.out ? "opacity-70" : ""}`}>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-medium">
                {r.name}
                {r.commander && <span className="font-normal text-muted"> · {r.commander}</span>}
              </span>
              <span className="block text-xs text-muted tabular-nums">{r.line}</span>
            </span>
            {r.winner ? <Badge tone="ok">Won</Badge> : r.out ? <Badge tone="muted">Out</Badge> : null}
          </li>
        ))}
      </ul>
      {summary.damage.length > 0 && (
        <div className="space-y-1">
          <p className="text-sm font-semibold">Commander damage</p>
          <ul className="space-y-0.5 text-sm text-muted tabular-nums">
            {summary.damage.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const pct = (s: { played: number; wins: number }) => `${Math.round((s.wins / s.played) * 100)}%`;
/** Commanders listed before "and N more". */
const OPPONENTS_SHOWN = 8;

/** By seat and by the commanders across the table. Nothing when neither was ever noted. */
export function TableStatsPanel({ stats }: { stats: TableStats }) {
  if (!stats.seats.length && !stats.opponents.length) return null;
  const more = stats.opponents.length - OPPONENTS_SHOWN;
  return (
    <section className="divide-y divide-line rounded-2xl border border-line bg-panel" aria-label="By seat and by opponent">
      {stats.seats.length > 0 && (
        <div className="space-y-2 p-4">
          <h2 className="text-sm font-semibold">By seat</h2>
          <ul className="grid grid-cols-[repeat(auto-fit,minmax(4.5rem,1fr))] gap-x-3 gap-y-2">
            {stats.seats.map((s) => (
              <li key={s.seat}>
                <p className="text-xs text-muted">{s.seat === 1 ? "Went first" : `Seat ${s.seat}`}</p>
                <p className="font-[family-name:var(--font-sora)] text-xl font-bold tabular-nums">{pct(s)}</p>
                <p className="text-xs text-muted tabular-nums">{winsOf(s)}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
      {stats.opponents.length > 0 && (
        <div className="space-y-1 p-4">
          <h2 className="text-sm font-semibold">Across the table</h2>
          <ul className="divide-y divide-line">
            {stats.opponents.slice(0, OPPONENTS_SHOWN).map((o) => (
              <li key={o.name} className="flex min-h-10 items-center justify-between gap-3 py-1.5 text-sm">
                <span className="min-w-0 truncate">{o.name}</span>
                <span className="shrink-0 text-muted tabular-nums">{winsOf(o)}</span>
              </li>
            ))}
          </ul>
          {more > 0 && (
            <p className="pt-1 text-xs text-muted">
              And {more} more {more === 1 ? "commander" : "commanders"}.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
