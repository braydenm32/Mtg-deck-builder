"use client";

import { useState } from "react";
import type { CommanderSuggestion } from "@/lib/deck/suggest";
import { CommanderPreview } from "./CommanderSuggestions";
import { SECONDARY } from "./bits";

/**
 * Find a commander's "Surprise me": deals one of the commanders you own (the ones with no deck yet
 * first) and shows the card, with the same Start a deck button as any other commander here. Another
 * deals again.
 */
export function RandomCommander() {
  const [shown, setShown] = useState<CommanderSuggestion>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  async function deal(not?: string) {
    setBusy(true);
    setNote("");
    const res = await fetch(`/api/commanders/random${not ? `?not=${encodeURIComponent(not)}` : ""}`).catch(() => undefined);
    setBusy(false);
    if (!res?.ok) return setNote("That didn’t work. Try again.");
    const { commander } = (await res.json()) as { commander: CommanderSuggestion | null };
    if (!commander) return setNote("None of your cards can be a commander yet.");
    setShown(commander);
  }

  return (
    <div className="max-w-xl space-y-2">
      <button type="button" className={`${SECONDARY} w-full`} onClick={() => void deal()} disabled={busy} aria-busy={busy} aria-haspopup="dialog">
        {busy && !shown ? "Picking…" : "Surprise me with one of mine"}
      </button>
      <p aria-live="polite" className={note ? "text-sm text-muted" : "sr-only"}>
        {note}
      </p>
      {shown && (
        <CommanderPreview key={shown.oracleId} s={shown} href={`/decks/new?commander=${encodeURIComponent(shown.oracleId)}`} onClose={() => setShown(undefined)}>
          <button type="button" className={`${SECONDARY} w-full`} onClick={() => void deal(shown.oracleId)} disabled={busy} aria-busy={busy}>
            {busy ? "Picking…" : "Another"}
          </button>
        </CommanderPreview>
      )}
    </div>
  );
}
