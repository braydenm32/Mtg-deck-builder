"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Segmented } from "@/components/scanner/Segmented";
import { BINDER_SORTS, binderPages, pageWords, POCKETS, SORT_LABEL, sortBinder, type BinderCard, type BinderSort } from "@/lib/collection/binder";
import { rememberView } from "@/lib/view-pref";

/*
 * A binder as pages: nine pockets at a time on a phone, two pages side by side on a laptop (an open
 * binder). Previous and Next flip, as do the arrow keys and a swipe. The pages follow the order you
 * pick, kept on this device for next time. Everything is here already, so a flip fetches nothing
 * but the pictures. Each pocket opens its card.
 */

const OPEN_BINDER = "(min-width: 900px)";
const STEP = "inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm disabled:opacity-40";

function Pocket({ card, lead }: { card: BinderCard | undefined; lead: boolean }) {
  if (!card) return <li className="aspect-[488/680] rounded-[4.5%] border border-dashed border-line" aria-hidden />;
  return (
    <li>
      <Link href={`/collection/${card.oracleId}`} className="group relative block aspect-[488/680] overflow-hidden rounded-[4.5%] bg-skeleton" aria-label={`${card.name}${card.quantity > 1 ? `, ${card.quantity} copies` : ""}${card.foil ? ", foil" : ""}`}>
        {card.image ? (
          <Image src={card.image} alt="" fill priority={lead} sizes="(min-width: 900px) 14vw, 31vw" className="object-cover transition group-hover:scale-[1.02]" />
        ) : (
          <span className="absolute inset-0 grid place-items-center p-2 text-center text-xs text-muted">{card.name}</span>
        )}
        {card.quantity > 1 && <span className="absolute right-1.5 top-1.5 rounded-full bg-black/75 px-2 py-0.5 text-xs font-semibold text-white tabular-nums">×{card.quantity}</span>}
        {card.foil && <span className="absolute bottom-1.5 left-1.5 rounded-full bg-black/75 px-2 py-0.5 text-[11px] font-medium text-white">Foil</span>}
      </Link>
    </li>
  );
}

export function BinderPages({ cards, sort: firstSort, values, remember = true }: { cards: BinderCard[]; sort: BinderSort; values: boolean; remember?: boolean }) {
  const [sort, setSort] = useState<BinderSort>(firstSort);
  const [at, setAt] = useState(0);
  const [open, setOpen] = useState(false);
  const touch = useRef<{ x: number; y: number }>(undefined);

  useEffect(() => {
    const q = window.matchMedia(OPEN_BINDER);
    const sync = () => setOpen(q.matches);
    sync();
    q.addEventListener("change", sync);
    return () => q.removeEventListener("change", sync);
  }, []);

  const pages = useMemo(() => binderPages(sortBinder(cards, sort)), [cards, sort]);
  const shown = open ? 2 : 1;
  // An open binder always shows a left and a right page: the left one is an even count in.
  const first = Math.min(open ? at - (at % 2) : at, Math.max(0, pages.length - 1));
  const flip = useCallback(
    (by: number) => setAt((a) => Math.max(0, Math.min(pages.length - 1, (open ? a - (a % 2) : a) + by * (open ? 2 : 1)))),
    [open, pages.length],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (e.key === "ArrowRight") flip(1);
      if (e.key === "ArrowLeft") flip(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flip]);

  const sorts = BINDER_SORTS.filter((s) => values || s !== "value");
  const last = first + shown >= pages.length;
  return (
    // On a laptop the open binder is only as wide as lets both pages and the buttons under them fit the window.
    <div className="space-y-3 min-[900px]:max-w-[max(40rem,calc((100vh_-_18.5rem)_*_1.435_+_7rem))]">
      <div
        className="grid gap-3 min-[900px]:grid-cols-2"
        onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY })}
        onTouchEnd={(e) => {
          const from = touch.current;
          touch.current = undefined;
          if (!from) return;
          const dx = e.changedTouches[0].clientX - from.x;
          const dy = e.changedTouches[0].clientY - from.y;
          // A sideways swipe flips; a scroll up or down doesn't.
          if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) flip(dx < 0 ? 1 : -1);
        }}
      >
        {Array.from({ length: shown }, (_, side) => {
          const page = pages[first + side];
          return (
            <ul key={side} className={`grid grid-cols-3 gap-2 rounded-2xl border border-line bg-panel p-2.5 sm:gap-3 sm:p-3 ${page ? "" : "opacity-60"}`} aria-label={page ? `Page ${first + side + 1}` : undefined} aria-hidden={page ? undefined : true}>
              {Array.from({ length: POCKETS }, (_, i) => (
                <Pocket key={page?.[i]?.id ?? `empty-${i}`} card={page?.[i]} lead={side === 0} />
              ))}
            </ul>
          );
        })}
      </div>
      <nav aria-label="Pages" className="flex items-center justify-between gap-2">
        <button type="button" className={STEP} onClick={() => flip(-1)} disabled={first === 0}>
          ← Previous
        </button>
        <span className="text-sm text-muted tabular-nums" aria-live="polite">
          {pageWords(first + 1, shown, pages.length)}
        </span>
        <button type="button" className={STEP} onClick={() => flip(1)} disabled={last}>
          Next →
        </button>
      </nav>
      {sorts.length > 1 && cards.length > 1 && (
        <div className="space-y-1 sm:max-w-md">
          <p id="binder-sort" className="text-sm text-muted">
            In order of
          </p>
          <Segmented
            name="binder-sort"
            labelledBy="binder-sort"
            value={sort}
            options={sorts.map((s) => ({ value: s, label: SORT_LABEL[s] }))}
            onChange={(v) => {
              setSort(v as BinderSort);
              setAt(0);
              if (remember) rememberView("binder", v);
            }}
          />
        </div>
      )}
    </div>
  );
}
