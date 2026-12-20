"use client";

import { useState } from "react";
import { ChevronIcon, SECONDARY, fmt } from "./bits";
import { CommanderSuggestions } from "./CommanderSuggestions";
import type { ReadyCommander } from "@/lib/deck/ready";

/** Rows a first look shows; More shows the rest of the kept ranking. */
const FIRST = 5;

/**
 * Find a commander's "Ready to build": the commanders you own, ranked by how many of the cards their
 * decks play most on EDHREC are free in your boxes (src/lib/deck/ready.ts). Tapping one shows the card;
 * its arrow starts a deck with it.
 */
export function ReadyToBuild({ list, waiting }: { list: ReadyCommander[]; waiting: number }) {
  const [all, setAll] = useState(false);
  if (!list.length && !waiting) return null;
  const shown = all ? list : list.slice(0, FIRST);
  return (
    <section aria-labelledby="ready" className="max-w-xl space-y-3">
      <h2 id="ready" className="flex items-baseline gap-2 text-lg font-semibold">
        Ready to build
        {list.length > 0 && <span className="text-sm font-normal text-muted tabular-nums">{fmt(list.length)}</span>}
      </h2>
      <p className="text-sm text-muted">
        {list.length ? "Your commanders, by how much of a typical deck for them is free in your boxes." : "Your commanders show up here, by how much of a typical deck for them is free in your boxes."}
        {waiting > 0 && ` ${fmt(waiting)} more of yours ${waiting === 1 ? "is" : "are"} looked up on EDHREC a few at a time, and show${waiting === 1 ? "s" : ""} up as ${waiting === 1 ? "it comes" : "they come"} in.`}
      </p>
      {shown.length > 0 && <CommanderSuggestions list={shown} />}
      {!all && list.length > FIRST && (
        <button type="button" className={`${SECONDARY} w-full gap-1`} onClick={() => setAll(true)}>
          More
          <ChevronIcon className="rotate-90" />
          <span className="sr-only"> commanders ready to build</span>
        </button>
      )}
    </section>
  );
}
