"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import { Badge } from "../ui";
import { RowGroup } from "./DeckRows";
import { Sheet } from "./Sheet";
import {
  parsePutBack,
  parseTicks,
  PULL_EVENT,
  pullCount,
  pullGroups,
  pullSummary,
  readPutBackRaw,
  readTicksRaw,
  toggleTick,
  writeTicks,
  type PullMode,
  type PullRow,
} from "./pull-list";

/*
 * The pull list to tick off, in a sheet over the deck's Overview: the deck's copies by box or binder,
 * basic lands last, one tap per card. The same list worded for putting cards back is offered before a
 * deck is retired, and kept on the device after (src/components/deck/pull-list.ts). It is drawn from
 * the deck the Overview already has, so it works offline wherever the Overview does.
 */

function subscribe(fn: () => void) {
  window.addEventListener(PULL_EVENT, fn);
  window.addEventListener("storage", fn);
  return () => {
    window.removeEventListener(PULL_EVENT, fn);
    window.removeEventListener("storage", fn);
  };
}

/** Tell every list and count on the page that the device's ticks or put-back list changed. */
export const pullChanged = () => window.dispatchEvent(new Event(PULL_EVENT));

/** The cards ticked off on this device for a deck's pull (or put-back) list, and a setter. */
export function useTicks(deckId: number, mode: PullMode): [string[], (next: string[]) => void] {
  const raw = useSyncExternalStore(
    subscribe,
    () => readTicksRaw(window.localStorage, deckId, mode),
    () => null,
  );
  const ticks = useMemo(() => parseTicks(raw), [raw]);
  return [
    ticks,
    (next) => {
      writeTicks(window.localStorage, deckId, mode, next);
      pullChanged();
    },
  ];
}

/** The put-back list saved on this device when the deck was retired, if any. */
export function usePutBack(deckId: number) {
  const raw = useSyncExternalStore(
    subscribe,
    () => readPutBackRaw(window.localStorage, deckId),
    () => null,
  );
  return useMemo(() => parsePutBack(raw), [raw]);
}

export function PullSheet({ deckId, rows, mode, onClose, footer }: { deckId: number; rows: PullRow[]; mode: PullMode; onClose: () => void; footer?: React.ReactNode }) {
  const [ticks, setTicks] = useTicks(deckId, mode);
  // Clearing loses every tick and has no Undo, so it asks once more.
  const [clearing, setClearing] = useState(false);
  const groups = useMemo(() => pullGroups(rows), [rows]);
  const count = pullCount(rows, ticks);
  const how = mode === "pull" ? "Tap a card as you take it out." : "Tap a card as you put it away.";
  return (
    <Sheet title={mode === "pull" ? "Pull list" : "Put-back list"} sub={`${pullSummary(mode, count)}. ${how}`} onClose={onClose}>
      <div className="-mx-3 max-h-[min(62dvh,600px)] space-y-3 overflow-y-auto overscroll-contain px-3 pb-2">
        {groups.map((g) => {
          const c = pullCount(g.rows, ticks);
          return (
            <RowGroup key={g.place} title={g.place} aside={<span className="text-sm tabular-nums text-muted">{c.done ? `${c.done} of ${c.of}` : c.of}</span>}>
              <ul className="grid gap-px overflow-hidden rounded-xl border border-line bg-line">
                {g.rows.map((r) => {
                  const on = ticks.includes(r.oracleId);
                  return (
                    <li key={r.oracleId} className="bg-panel">
                      <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-1 text-[15px]">
                        <input type="checkbox" className="h-5 w-5 shrink-0 accent-[var(--accent)]" checked={on} onChange={() => setTicks(toggleTick(ticks, r.oracleId))} />
                        <span className={`min-w-0 flex-1 truncate ${on ? "text-muted line-through" : ""}`}>
                          {r.quantity > 1 && <span className="text-muted">{r.quantity}× </span>}
                          {r.name}
                        </span>
                        {r.commander && <Badge tone="accent">Commander</Badge>}
                        {r.proxy && <Badge>Proxy</Badge>}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </RowGroup>
          );
        })}
      </div>
      {ticks.length > 0 && (
        <button
          type="button"
          className="sheet-link justify-center text-sm text-muted"
          onClick={() => {
            if (!clearing) return setClearing(true);
            setTicks([]);
            setClearing(false);
          }}
          onBlur={() => setClearing(false)}
        >
          {clearing ? `Tap again to clear ${ticks.length === 1 ? "the tick" : `all ${ticks.length} ticks`}` : "Clear the ticks"}
        </button>
      )}
      {footer}
    </Sheet>
  );
}

/**
 * The Overview pull-list card's line: "12 of 71 pulled" and the button that opens the list. A retired
 * deck shows the put-back list saved on this device when it was retired, if there is one.
 */
export function PullListLine({ deckId, rows, retired }: { deckId: number; rows: PullRow[]; retired: boolean }) {
  const [open, setOpen] = useState(false);
  const saved = usePutBack(deckId);
  const mode: PullMode = retired ? "back" : "pull";
  const list = retired ? (saved?.rows ?? []) : rows;
  const [ticks] = useTicks(deckId, mode);
  if (!list.length) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 border-t border-line pt-2">
      <span className="text-sm tabular-nums text-muted">{pullSummary(mode, pullCount(list, ticks))}</span>
      <button type="button" className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm font-medium hover:bg-background" onClick={() => setOpen(true)}>
        {retired ? "Put them back" : "Tick them off"}
      </button>
      {open && <PullSheet deckId={deckId} rows={list} mode={mode} onClose={() => setOpen(false)} />}
    </div>
  );
}
