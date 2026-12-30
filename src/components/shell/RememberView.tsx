"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { rememberView, savedView, VIEWS, type Screen } from "@/lib/view-pref";

/**
 * Remembers how this screen is being shown (rows or pictures) on this device, so it opens the same
 * way next time. Draws nothing. Pages kept from a moment ago are dropped when the view changes, or
 * coming back within half a minute would show the old one.
 */
export function RememberView({ screen, view }: { screen: Screen; view: string }) {
  const router = useRouter();
  useEffect(() => {
    if ((savedView(screen, document.cookie) ?? VIEWS[screen].fallback) === view) return;
    rememberView(screen, view);
    // Offline there's nothing to fetch again (a deck's tabs are drawn on the device): the choice is still kept.
    if (navigator.onLine !== false) router.refresh();
  }, [screen, view, router]);
  return null;
}
