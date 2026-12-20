"use client";

import { useState } from "react";
import type { StandIn } from "@/lib/deck/stand-ins";
import { editsWait, queueDeckEdit, undoDeckEdit } from "@/lib/offline/outbox";
import { showDeckToast } from "./DeckRowActions";

/**
 * Under the Missing tab's cards to buy or proxy: cards of yours with a free copy that do the same job,
 * to play for now (src/lib/deck/stand-ins.ts). "Use for now" puts yours in and moves the missing card
 * to Maybe, so it's there to put back once you have it; one Undo takes back both. Looked up when asked
 * (it reads your whole collection, as Find swaps does), so it needs a connection.
 */
export function StandIns({ deckId }: { deckId: number }) {
  const [list, setList] = useState<StandIn[]>();
  const [state, setState] = useState<"idle" | "looking" | "failed">("idle");

  async function find() {
    setState("looking");
    const res = await fetch(`/api/decks/${deckId}/stand-ins`).catch(() => undefined);
    if (!res?.ok) return setState("failed");
    setList(((await res.json()) as { standIns: StandIn[] }).standIns);
    setState("idle");
  }

  function use(s: StandIn) {
    const m = s.missing;
    const toMaybe = queueDeckEdit({
      kind: "patch",
      deckId,
      rowId: m.rowId,
      card: { oracleId: m.oracleId, name: m.name, board: m.board, locked: m.locked, acquire: m.acquire, roles: null, tags: [] },
      patch: { board: "maybe" },
    });
    const add = queueDeckEdit({ kind: "add", deckId, oracleId: s.use.oracleId, name: s.use.name, board: "main" });
    setList((cur) => cur?.filter((x) => x !== s));
    showDeckToast({
      message: `${s.use.name} in for now; ${m.name} is on Maybe${editsWait() ? ". Saved on this device until it can be sent." : ""}`,
      undo: async () => {
        const took = undoDeckEdit(add);
        const ok = undoDeckEdit(toMaybe) && took;
        if (ok) setList((cur) => (cur ? [s, ...cur] : cur));
        return ok;
      },
      local: true,
    });
  }

  if (!list)
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <p className="text-sm text-muted">{state === "failed" ? "Couldn’t look just now. Check the connection and try again." : "Cards of yours that do the same jobs, to play for now."}</p>
        <button
          type="button"
          className="inline-flex min-h-11 items-center text-sm font-medium text-accent disabled:opacity-50"
          onClick={() => void find()}
          disabled={state === "looking"}
        >
          {state === "looking" ? "Looking through your collection…" : "Find stand-ins"}
        </button>
      </div>
    );
  if (!list.length) return <p className="text-sm text-muted">None of your free cards does the same job as these.</p>;
  return (
    <section className="space-y-2" aria-labelledby="stand-ins-h">
      <h3 id="stand-ins-h" className="text-sm font-semibold">
        Yours to play for now
      </h3>
      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
        {list.map((s) => (
          <li key={s.missing.rowId} className="flex min-h-14 items-center gap-3 py-2 pr-1 pl-3">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-medium">{s.use.name}</span>
              <span className="block truncate text-xs text-muted">
                for {s.missing.name} · {s.why}
                {s.use.place ? ` · ${s.use.place}` : ""}
              </span>
            </span>
            <button type="button" className="inline-flex min-h-11 shrink-0 items-center rounded-xl px-3 text-sm font-semibold text-accent hover:bg-background" onClick={() => use(s)}>
              Use for now
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
