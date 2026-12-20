"use client";

import type { Origin } from "@/lib/nav";

/**
 * The last in-app link followed in this tab: the page it was tapped on (address and title) and where it
 * led. Kept in memory only, so it lasts while the app stays open and is gone after a reload, in a new
 * tab or from a shared link: Back then goes to the page's parent as usual (backLink in src/lib/nav.ts).
 */
let last: { origin: Origin; fromPath: string; to: string } | null = null;

/** Noted by the shell for a plain tap on an in-app link that goes to another page. */
export function noteLink(from: string, to: string, label: string) {
  last = { origin: { from, label }, fromPath: from.split(/[?#]/)[0], to };
}

/** The page this one was reached from, when the last link followed led here. Safe to call while drawing. */
export function originOf(pathname: string): Origin | null {
  return last?.to === pathname ? last.origin : null;
}

/**
 * Called once a page is on screen: arriving anywhere but where the last link led or back where it was
 * tapped (search, a form, a reload) forgets it, so a stale origin never names the wrong page.
 */
export function settleOrigin(pathname: string) {
  if (last && last.to !== pathname && last.fromPath !== pathname) last = null;
}
