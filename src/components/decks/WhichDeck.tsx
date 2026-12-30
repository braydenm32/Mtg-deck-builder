"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { Sheet } from "@/components/deck/Sheet";
import { pickTonight, tonightPool, type TonightDeck } from "@/lib/deck/tonight";
import { ChevronIcon, SECONDARY } from "./bits";

export type TonightChoice = TonightDeck & { name: string; art: string | null; line: string };

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * Play's "Which deck tonight?": the app picks one of the decks you could take, leaning towards the
 * ones that haven't been out lately (src/lib/deck/tonight.ts). Another deals again; Play it opens
 * that deck's life counter. Nothing is fetched: the decks are on the page already.
 */
export function WhichDeck({ decks }: { decks: TonightChoice[] }) {
  const [pick, setPick] = useState<TonightChoice>();
  // With one deck to take there's nothing to choose between.
  if (tonightPool(decks).length < 2) return null;
  const deal = () => setPick((was) => pickTonight(decks, today(), Math.random(), was?.id));
  return (
    <>
      <button type="button" className="flex min-h-16 w-full items-center gap-3 rounded-xl border border-line bg-panel p-3 text-left hover:bg-background" onClick={deal} aria-haspopup="dialog">
        <span className="min-w-0 flex-1">
          <span className="block font-medium">Which deck tonight?</span>
          <span className="block text-sm text-muted">Can&rsquo;t decide? Let the app pick. The ones that haven&rsquo;t been out lately come up more.</span>
        </span>
        <ChevronIcon />
      </button>
      {pick && (
        <Sheet title="Tonight, play" sub="Picked from the decks you could take, leaning towards the ones you haven’t played lately." onClose={() => setPick(undefined)}>
          <div className="space-y-3 px-3 pb-2">
            <div className="overflow-hidden rounded-2xl border border-line bg-panel" aria-live="polite">
              <div className="relative aspect-[16/9] w-full bg-skeleton">{pick.art && <Image src={pick.art} alt="" fill sizes="(min-width: 640px) 480px, 100vw" className="object-cover" />}</div>
              <div className="p-4">
                <p className="truncate font-[family-name:var(--font-sora)] text-xl font-bold">{pick.name}</p>
                <p className="text-sm text-muted tabular-nums">{pick.line}</p>
              </div>
            </div>
            <Link href={`/decks/${pick.id}/play`} className="inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-accent px-4 text-base font-semibold text-accent-fg">
              Play it
            </Link>
            <button type="button" className={`${SECONDARY} w-full`} onClick={deal}>
              Another
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
