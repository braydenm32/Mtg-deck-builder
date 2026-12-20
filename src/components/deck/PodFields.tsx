"use client";

import { useEffect, useState } from "react";
import type { Pod } from "@/lib/deck/games";
import { cardIndex, refreshCardIndex, searchCardIndex, type IndexCard } from "@/lib/offline/card-index";

/**
 * "Who was at the table", for a game in the log: your seat (1 went first) and the other players'
 * commanders. All of it optional. The names come from the card list on this device (possible
 * commanders only), so it works at the table with no signal; without that list it asks the server.
 * Commanders you've noted before come up first when a field is empty.
 */

const RECENT = "game-log.recent-commanders";
const RECENT_KEEP = 12;

/** Commanders you've noted lately, newest first. */
function recent(): string[] {
  try {
    return (JSON.parse(window.localStorage.getItem(RECENT) ?? "[]") as string[]).filter((s) => typeof s === "string");
  } catch {
    return [];
  }
}

/** Remember the commanders in a game just logged, so they're a tap away next time. */
export function rememberOpponents(names: readonly string[] | undefined) {
  if (!names?.length) return;
  try {
    const next = [...new Set([...names, ...recent()])].slice(0, RECENT_KEEP);
    window.localStorage.setItem(RECENT, JSON.stringify(next));
  } catch {
    // No storage: nothing to remember.
  }
}

/** The pod with blanks left out, or undefined when nothing was noted. */
export function podToSend(pod: Pod): Pod | undefined {
  const opponents = (pod.opponents ?? []).map((o) => o.trim()).filter(Boolean);
  const out: Pod = { ...(pod.seat ? { seat: pod.seat } : {}), ...(opponents.length ? { opponents } : {}) };
  return Object.keys(out).length ? out : undefined;
}

const CHIP = "inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded-xl border text-sm font-semibold";
const ON = "border-accent bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-foreground";

export function PodFields({ players, pod, onChange, names }: { players: number; pod: Pod; onChange: (p: Pod) => void; names?: string[] }) {
  const others = Math.max(0, players - 1);
  const opponents = pod.opponents ?? [];
  const setOpponent = (i: number, name: string) => {
    const next = Array.from({ length: others }, (_, j) => opponents[j] ?? "");
    next[i] = name;
    onChange({ ...pod, opponents: next });
  };
  return (
    <div className="space-y-3">
      <fieldset className="space-y-1">
        <legend className="text-sm text-muted">Your seat (1 went first)</legend>
        <div className="flex gap-2">
          {Array.from({ length: players }, (_, i) => i + 1).map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={pod.seat === n}
              onClick={() => onChange({ ...pod, seat: pod.seat === n ? undefined : n })}
              className={`${CHIP} ${pod.seat === n ? ON : "border-line text-muted"}`}
            >
              {n}
            </button>
          ))}
        </div>
      </fieldset>
      {others > 0 && (
        <div className="space-y-2">
          <p className="text-sm text-muted">Their commanders</p>
          {Array.from({ length: others }, (_, i) => (
            <CommanderField key={i} label={names?.[i + 1] ? `${names[i + 1]}’s commander` : `Player ${i + 2}’s commander`} value={opponents[i] ?? ""} onChange={(v) => setOpponent(i, v)} />
          ))}
        </div>
      )}
    </div>
  );
}

type Hit = { oracleId: string; name: string };

function CommanderField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [focused, setFocused] = useState(false);
  const [hits, setHits] = useState<Hit[]>([]);
  const [index, setIndex] = useState<IndexCard[] | null>(null);

  function ready() {
    setFocused(true);
    if (index) return;
    void cardIndex().then((cards) => (cards ? setIndex(cards) : refreshCardIndex().then(() => cardIndex().then(setIndex))));
  }

  useEffect(() => {
    const q = value.trim();
    if (q.length < 2) return setHits(focused ? recent().map((name) => ({ oracleId: name, name })).slice(0, 5) : []);
    if (index) return setHits(searchCardIndex(index, q, { commander: true, limit: 5 }));
    const t = setTimeout(async () => {
      const res = await fetch(`/api/cards/search?commander=1&q=${encodeURIComponent(q)}`).catch(() => undefined);
      if (res?.ok) setHits(((await res.json()) as { cards: Hit[] }).cards.slice(0, 5));
    }, 150);
    return () => clearTimeout(t);
  }, [value, index, focused]);

  const shown = focused ? hits.filter((h) => h.name !== value) : [];
  return (
    <div>
      <input
        className="h-11 w-full rounded-xl border border-line bg-panel px-3 text-base md:text-sm"
        placeholder={label}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={ready}
        // Late enough for a tap on a name to land first.
        onBlur={() => setTimeout(() => setFocused(false), 150)}
        autoComplete="off"
      />
      {shown.length > 0 && (
        <ul className="mt-1 divide-y divide-line overflow-hidden rounded-xl border border-line">
          {shown.map((h) => (
            <li key={h.oracleId}>
              <button
                type="button"
                className="flex min-h-11 w-full items-center px-3 text-left text-sm hover:bg-(--panel-2)"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange(h.name);
                  setFocused(false);
                }}
              >
                {h.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
