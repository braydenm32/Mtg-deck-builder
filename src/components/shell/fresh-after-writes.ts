"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Pages you just saw are reused for 30 seconds when you go back to them (`staleTimes.dynamic` in
 * next.config.ts), so hopping between a deck's tabs doesn't wait on the server each time. That is only
 * right if every change you make clears those saved pages. Most writes already redraw the page with
 * router.refresh(), which clears them all; this catches the ones that don't (a card added by name, a
 * scan, a deck note, a new deck that opens straight away): after a change the server accepted, if the
 * page wasn't redrawn within a moment, it is, and the saved pages go with it.
 */

/** Asks with POST but changes nothing. */
const READ_ONLY = new Set(["/api/scan", "/api/scan/page", "/api/scan/printings", "/api/import/preview", "/api/push/test"]);

/** How long a write's own page waits for its router.refresh() before this one does it. */
const GRACE_MS = 1500;

/** Does this request change something the app's pages show? */
export function isWrite(method: string, url: URL, origin: string): boolean {
  if (url.origin !== origin || !url.pathname.startsWith("/api/")) return false;
  if (["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) return false;
  return !READ_ONLY.has(url.pathname.replace(/\/$/, ""));
}

/** A Next.js request for the page on screen's server render (a redraw), not a prefetch. */
export function isRedraw(headers: Headers, url: URL, here: { origin: string; pathname: string }): boolean {
  return headers.get("rsc") === "1" && !headers.get("next-router-prefetch") && url.origin === here.origin && url.pathname === here.pathname;
}

let refresh: (() => void) | null = null;
let installed = false;
let lastRedraw = 0;
let timer: number | undefined;

function afterWrite(at: number) {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (lastRedraw >= at) return;
    lastRedraw = Date.now();
    refresh?.();
  }, GRACE_MS);
}

function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    let url: URL | null = null;
    let method = "GET";
    let headers: Headers | null = null;
    try {
      url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
      method = init?.method ?? (input instanceof Request ? input.method : "GET");
      headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    } catch {
      url = null;
    }
    if (url && headers && isRedraw(headers, url, window.location)) lastRedraw = Date.now();
    const res = await original(input, init);
    if (url && res.ok && isWrite(method, url, window.location.origin)) afterWrite(Date.now());
    return res;
  };
}

/** Used once, by the app's frame (AppShell). */
export function useFreshAfterWrites() {
  const router = useRouter();
  useEffect(() => {
    refresh = () => router.refresh();
    install();
  }, [router]);
}
