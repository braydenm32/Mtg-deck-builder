"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/*
 * The app-wide toast: "Removed Sol Ring · Undo", "Saved", "Couldn't save that". Any page reports a
 * save with showDeckToast() and mounts one <DeckToast /> to show it (it sits above the phone's
 * bottom bar). It began in the deck tabs, hence the name; collection, alerts, places, wants and
 * Today all use it now. (src/components/add/Toast.tsx is the add-cards form's own small note.)
 */

const TOAST_EVENT = "deck-toast";
/**
 * `local`: the undo goes through the outbox, which redraws the page itself once it's sent.
 * `link`: a page to look at what was done ("See changes" after a rebuild), shown where Undo would be.
 */
export type Toast = { message: string; undo?: () => Promise<unknown>; error?: boolean; local?: boolean; link?: { label: string; href: string } };

/** The last toast, so a tab drawn afresh (on the device, when an edit has to wait) still shows it. */
let last: (Toast & { at: number }) | undefined;
const RECENT_MS = 8000;

/** Report a save (or a failure) in the toast. */
export function showDeckToast(t: Toast) {
  last = { ...t, at: Date.now() };
  window.dispatchEvent(new CustomEvent<Toast>(TOAST_EVENT, { detail: t }));
}
const toast = showDeckToast;

/** The toast every save reports to: "Removed Sol Ring · Undo". Sits above the phone's bottom bar. */
export function DeckToast() {
  const router = useRouter();
  // A toast from just now (this tab was drawn afresh after it was shown) carries on here.
  const [t, setT] = useState<(Toast & { at: number }) | undefined>(() => (last && Date.now() - last.at < RECENT_MS ? last : undefined));
  useEffect(() => {
    const on = (e: Event) => setT(last ?? { ...(e as CustomEvent<Toast>).detail, at: Date.now() });
    window.addEventListener(TOAST_EVENT, on);
    return () => window.removeEventListener(TOAST_EVENT, on);
  }, []);
  // A plain "saved" goes away by itself; one with Undo stays until you dismiss it or do something else.
  useEffect(() => {
    if (!t || t.undo || t.link) return;
    const h = setTimeout(
      () => {
        setT(undefined);
        if (last?.at === t.at) last = undefined;
      },
      Math.max(0, 4000 - (Date.now() - t.at)),
    );
    return () => clearTimeout(h);
  }, [t]);
  async function undo() {
    const u = t?.undo;
    const local = t?.local;
    setT(undefined);
    last = undefined;
    if (!u) return;
    const res = await u().catch(() => undefined);
    const failed = (res instanceof Response && !res.ok) || res === false;
    toast(failed ? { message: local ? "That can't be undone here. Change it from its row." : "Couldn't undo that. Try again.", error: true } : { message: "Undone" });
    if (!local) router.refresh();
  }
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-4 bottom-[calc(84px+env(safe-area-inset-bottom))] z-[45] mx-auto max-w-md min-[900px]:bottom-6">
      {t && (
        <div
          key={t.at}
          className={`pointer-events-auto flex items-center justify-between gap-3 rounded-2xl border bg-[var(--panel-2)] py-1 pl-4 pr-1 shadow-xl transition-[translate,opacity] duration-200 starting:translate-y-2 starting:opacity-0 ${t.error ? "border-danger" : "border-line"}`}
        >
          <span className={`min-w-0 py-2 text-sm ${t.error ? "text-danger" : ""}`}>{t.message}</span>
          <span className="flex shrink-0">
            {t.link && !t.undo && (
              <Link
                href={t.link.href}
                className="inline-flex min-h-11 items-center px-3 text-sm font-semibold text-accent"
                onClick={() => {
                  setT(undefined);
                  last = undefined;
                }}
              >
                {t.link.label}
              </Link>
            )}
            {t.undo && (
              <button type="button" className="inline-flex min-h-11 items-center px-3 text-sm font-semibold text-accent" onClick={undo}>
                Undo
              </button>
            )}
            <button
              type="button"
              className="inline-flex h-11 w-11 items-center justify-center text-muted"
              onClick={() => {
                setT(undefined);
                last = undefined;
              }}
              aria-label="Dismiss"
            >
              ✕
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
