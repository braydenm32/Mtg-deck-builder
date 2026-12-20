"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { DEFAULT_TARGETS, type Targets } from "@/lib/deck/build";
import { showDeckToast } from "../shell/Toast";

/** The targets you can set, with the bounds the server takes (buildSettingsSchema). */
const ROWS: { key: keyof Targets; label: string; min: number; max: number }[] = [
  { key: "lands", label: "Lands", min: 20, max: 50 },
  { key: "ramp", label: "Ramp", min: 0, max: 25 },
  { key: "draw", label: "Card draw", min: 0, max: 25 },
  { key: "removal", label: "Removal", min: 0, max: 25 },
  { key: "wipe", label: "Board wipes", min: 0, max: 10 },
];

const step = "h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40";

/**
 * Deck settings: how many lands, ramp, card draw, removal and board wipes this deck aims for. The
 * builder fills to them and the Overview's Health list checks against them. Lands start on Auto (the
 * curve decides); a + or − sets your own number. Saved together, so tapping through doesn't save each step.
 */
export function RoleTargets({ deckId, targets = {}, landGuess }: { deckId: number; targets?: Partial<Targets>; landGuess: number }) {
  const router = useRouter();
  const [draft, setDraft] = useState<Partial<Targets>>(targets);
  const [busy, setBusy] = useState(false);
  const valueOf = (key: keyof Targets) => draft[key] ?? (key === "lands" ? landGuess : DEFAULT_TARGETS[key]);
  const same = (a: Partial<Targets>, b: Partial<Targets>) => ROWS.every((r) => a[r.key] === b[r.key]);
  const changed = !same(draft, targets);
  const own = ROWS.some((r) => targets[r.key] !== undefined);

  async function save(next: Partial<Targets>, message: string) {
    setBusy(true);
    const res = await fetch(`/api/decks/${deckId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: { targets: next } }),
    }).catch(() => undefined);
    setBusy(false);
    if (!res?.ok) return showDeckToast({ message: "That didn’t save. Try again.", error: true });
    setDraft(next);
    showDeckToast({
      message,
      undo: () => fetch(`/api/decks/${deckId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: { targets } }) }),
    });
    router.refresh();
  }

  function bump(key: keyof Targets, by: number) {
    const row = ROWS.find((r) => r.key === key)!;
    const next = Math.min(row.max, Math.max(row.min, valueOf(key) + by));
    // Back on the usual number counts as not set (lands stay yours once you've stepped them).
    setDraft((d) => {
      const out = { ...d, [key]: next };
      if (key !== "lands" && next === DEFAULT_TARGETS[key]) delete out[key];
      return out;
    });
  }

  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Role targets</h2>
      <p className="text-sm text-muted">How many of each the builder aims for, and the Health list checks. Rebuild to apply a change.</p>
      <ul className="grid gap-x-6 sm:grid-cols-2">
        {ROWS.map((r) => {
          const auto = r.key === "lands" && draft.lands === undefined;
          const value = valueOf(r.key);
          return (
            <li key={r.key} className="flex min-h-12 items-center gap-2">
              <span className="min-w-0 flex-1 text-sm">
                {r.label}
                {auto && <span className="text-muted"> · auto</span>}
              </span>
              <button type="button" className={step} disabled={busy || value <= r.min} onClick={() => bump(r.key, -1)} aria-label={`One fewer ${r.label.toLowerCase()}`}>
                −
              </button>
              <span className={`w-8 text-center font-semibold tabular-nums ${auto ? "text-muted" : ""}`} aria-label={`${r.label}: ${value}${auto ? ", worked out from the curve" : ""}`}>
                {value}
              </span>
              <button type="button" className={step} disabled={busy || value >= r.max} onClick={() => bump(r.key, 1)} aria-label={`One more ${r.label.toLowerCase()}`}>
                +
              </button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-x-1">
        {changed && (
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-md border border-line bg-panel px-4 text-sm font-medium hover:bg-background disabled:opacity-50"
            disabled={busy}
            onClick={() => void save(draft, "Targets saved. Rebuild to apply them.")}
          >
            {busy ? "Saving…" : "Save targets"}
          </button>
        )}
        {changed && (
          <button type="button" className="inline-flex min-h-11 items-center px-3 text-sm text-muted hover:text-foreground" onClick={() => setDraft(targets)} disabled={busy}>
            Cancel
          </button>
        )}
        {!changed && own && (
          <button
            type="button"
            className="-mx-2 inline-flex min-h-11 items-center px-2 text-sm font-medium text-accent disabled:opacity-50"
            disabled={busy}
            onClick={() => void save({}, "Back to the usual targets. Rebuild to apply them.")}
          >
            Use the usual targets
          </button>
        )}
      </div>
    </section>
  );
}
