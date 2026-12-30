"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { showDeckToast } from "@/components/deck/DeckRowActions";
import { Sheet } from "@/components/deck/Sheet";
import { NAME_MAX } from "@/lib/deck/pod";
import { SECONDARY } from "./bits";

/**
 * Change a friend's name in every game they're in: to fix a spelling, or to put two spellings of
 * one person together (typing a name that's already here joins them). `others` are those names.
 */
export function RenameFriend({ name, others }: { name: string; others: string[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(name);
  const [busy, setBusy] = useState(false);
  const next = to.trim();
  const joins = others.find((o) => o.toLowerCase() === next.toLowerCase());

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!next || next === name) return setOpen(false);
    setBusy(true);
    const res = await fetch("/api/friends/rename", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: name, to: next }) }).catch(() => undefined);
    setBusy(false);
    if (!res?.ok) return showDeckToast({ message: "That name didn’t save. Try again.", error: true });
    const { games } = (await res.json()) as { games: number };
    showDeckToast({ message: `${joins ? `Joined with ${joins}` : `Now ${next}`} in ${games} ${games === 1 ? "game" : "games"}` });
    setOpen(false);
    router.replace(`/decks/friends?who=${encodeURIComponent(joins ?? next)}`);
  }

  return (
    <>
      <button
        type="button"
        className={SECONDARY}
        onClick={() => {
          setTo(name);
          setOpen(true);
        }}
        aria-haspopup="dialog"
      >
        Change name
      </button>
      {open && (
        <Sheet title={`Change ${name}’s name`} sub="It changes in every game they’re in. Type a name that’s already in your list to put the two together." onClose={() => setOpen(false)}>
          <form className="space-y-3 px-3 pb-2" onSubmit={(e) => void save(e)}>
            <input
              className="h-12 w-full rounded-xl border border-line bg-panel px-3 text-base"
              aria-label="Their name"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              maxLength={NAME_MAX}
              autoComplete="off"
              autoFocus
            />
            {joins && <p className="text-sm text-muted">{joins} is already in your list: their games will be put together.</p>}
            <button type="submit" disabled={busy || !next} className="inline-flex min-h-12 w-full items-center justify-center rounded-xl border border-line text-sm font-semibold hover:bg-background disabled:opacity-50">
              {busy ? "Saving…" : joins ? `Join with ${joins}` : "Save"}
            </button>
          </form>
        </Sheet>
      )}
    </>
  );
}
