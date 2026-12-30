"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { Sheet } from "@/components/deck/Sheet";
import { PRIMARY } from "./bits";

export type PlayDeck = { id: number; name: string; image: string | null; line: string };

/**
 * The Play page's one main button: pick the deck you're playing, and its life counter opens.
 * With one deck there's nothing to pick, so the button goes straight there.
 */
export function StartGame({ decks }: { decks: PlayDeck[] }) {
  const [open, setOpen] = useState(false);
  if (decks.length === 1) {
    return (
      <Link href={`/decks/${decks[0].id}/play`} className={PRIMARY}>
        Start a game
      </Link>
    );
  }
  return (
    <>
      <button type="button" className={PRIMARY} onClick={() => setOpen(true)} aria-haspopup="dialog">
        Start a game
      </button>
      {open && (
        <Sheet title="Which deck are you playing?" sub="Its life counter opens, and logs the game when it's over." onClose={() => setOpen(false)}>
          <div className="max-h-[60vh] overflow-y-auto">
            {decks.map((d) => (
              <Link key={d.id} href={`/decks/${d.id}/play`} className="sheet-link gap-3">
                <span className="relative aspect-[488/680] w-8 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
                  {d.image && <Image src={d.image} alt="" fill sizes="32px" className="object-cover" />}
                </span>
                <span className="min-w-0 flex-1 py-2">
                  <span className="block truncate">{d.name}</span>
                  <span className="block truncate text-[13px] text-muted">{d.line}</span>
                </span>
              </Link>
            ))}
          </div>
        </Sheet>
      )}
    </>
  );
}
