"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ColourPicker } from "@/components/ColourPicker";
import { LookPicker } from "@/components/deck/LookSettings";
import { colorsParam } from "@/lib/cards/normalize";
import { lookHref } from "@/lib/aesthetic/params";
import { aestheticLabel, hasAesthetic, type Aesthetic } from "@/lib/aesthetic/settings";
import { ChevronIcon, PRIMARY } from "./bits";

/*
 * Start from a look: choose how the deck should look (a vibe, what the art shows, full art, an
 * artist) and its colours if you like, then see the commanders that suit it. The choice goes in the
 * page's address, so Back steps through what you tried. Once there are results, the pickers fold
 * away behind "Change the look".
 */

export function LookFinder({
  initial,
  colours: initialColours,
  owned,
  artists,
  folded,
}: {
  initial: Aesthetic;
  colours?: string;
  owned: { id: string; copies: number }[];
  artists: { name: string; copies: number }[];
  /** Results are showing: keep the pickers behind "Change the look". */
  folded: boolean;
}) {
  const router = useRouter();
  const [look, setLook] = useState<Aesthetic>(initial);
  const [colours, setColours] = useState(initialColours);
  const [pending, start] = useTransition();
  const ready = hasAesthetic(look);
  const find = () => start(() => router.push(lookHref("/decks/look", look, { colors: colours === undefined ? undefined : colorsParam(colours) })));

  const form = (
    <div className="space-y-5">
      <LookPicker value={look} onChange={setLook} owned={owned} artists={artists} idPrefix="start-look" vibeFirst />
      <ColourPicker label="Deck colours (optional)" value={colours} onChange={setColours} />
      <div className="space-y-2">
        <button type="button" className={`${PRIMARY} min-h-12 w-full rounded-xl text-base sm:w-auto sm:px-6`} disabled={!ready || pending} onClick={find}>
          {pending ? "Looking…" : "Find commanders for this look"}
        </button>
        {!ready && <p className="text-sm text-muted">Pick a vibe, what the art shows, or a printing look first.</p>}
      </div>
    </div>
  );

  if (!folded) return <div className="rounded-2xl border border-line bg-panel p-4">{form}</div>;
  return (
    <details className="group rounded-2xl border border-line bg-panel">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 text-sm">
        <span className="font-medium">Change the look</span>
        <span className="min-w-0 flex-1 truncate text-muted">{aestheticLabel(initial)}</span>
        <ChevronIcon className="transition-transform group-open:rotate-90" />
      </summary>
      <div className="border-t border-line p-4">{form}</div>
    </details>
  );
}
