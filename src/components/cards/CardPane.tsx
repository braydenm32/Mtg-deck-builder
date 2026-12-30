"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { largePicture } from "@/components/deck/slots";

/** The pane shows from this width up: below it the rows need the room (and a phone has none). */
const WIDE = "(min-width: 1360px)";

/**
 * On a wide laptop, a large picture of the card under the pointer (or the one the keyboard is on)
 * stays in view beside a list of card rows, so a list still shows the cards. It reads the picture
 * from the row's own thumbnail, so any list of rows works inside it. Draws only its children on a
 * narrower screen, and when `on` is false (a view that is already pictures).
 */
export function CardPane({ on = true, gap = "space-y-4", children }: { on?: boolean; /** The space between the children, as their parent had it. */ gap?: string; children: React.ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<string>();

  const show = useCallback((from: EventTarget | null) => {
    if (!(from instanceof Element) || !window.matchMedia(WIDE).matches) return;
    const thumb = from.closest("li")?.querySelector("img");
    const picture = thumb?.currentSrc || thumb?.src;
    if (picture) setSrc(largePicture(picture));
  }, []);

  // Until the pointer is on a row, the first card of the list; and again when the list changes under
  // it (the next page, a new search) and the card it was showing is no longer there.
  useEffect(() => {
    if (!on || !window.matchMedia(WIDE).matches) return;
    const thumbs = [...(list.current?.querySelectorAll<HTMLImageElement>("li img") ?? [])].map((img) => largePicture(img.currentSrc || img.src)).filter(Boolean);
    if (thumbs.length && (!src || !thumbs.includes(src))) setSrc(thumbs[0]);
  }, [on, src, children]);

  if (!on) return <>{children}</>;
  return (
    <div className="min-[1360px]:grid min-[1360px]:grid-cols-[minmax(0,1fr)_18rem] min-[1360px]:items-start min-[1360px]:gap-6">
      <div ref={list} className={`min-w-0 ${gap}`} onPointerOver={(e) => show(e.target)} onFocus={(e) => show(e.target)}>
        {children}
      </div>
      {/* The same card as the row, larger: nothing a screen reader needs twice. */}
      <aside aria-hidden className="sticky top-32 hidden min-[1360px]:block">
        <span className="relative block aspect-[488/680] w-full overflow-hidden rounded-[4.5%] bg-skeleton">
          {src && <Image src={src} alt="" fill sizes="288px" className="object-cover" />}
        </span>
      </aside>
    </div>
  );
}
