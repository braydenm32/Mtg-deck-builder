"use client";

import { useEffect, useState } from "react";
import { ADD_TABS } from "@/lib/nav";

/**
 * "Add opens where you left off" (Settings, off unless turned on): this device remembers the Add cards
 * tab used last (Scan, Type a name or Import a file), and the Add button opens it. Both live in this
 * device's storage, like the theme, so a phone and a laptop can differ.
 */
const ON_KEY = "commandery:add-remembers";
const LAST_KEY = "commandery:add-last";
const CHANGED = "tutor-add-tab-setting";

export function rememberAddOn(): boolean {
  try {
    return localStorage.getItem(ON_KEY) === "1";
  } catch {
    return false;
  }
}

export function setRememberAdd(on: boolean) {
  try {
    if (on) localStorage.setItem(ON_KEY, "1");
    else localStorage.removeItem(ON_KEY);
  } catch {
    // Storage blocked: the setting can't stick on this device.
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** Notes the Add cards tab on screen, if `pathname` is one. */
export function noteAddTab(pathname: string) {
  if (!(ADD_TABS as readonly string[]).includes(pathname)) return;
  try {
    localStorage.setItem(LAST_KEY, pathname);
  } catch {
    // Storage blocked: Add opens its usual page.
  }
}

/** The setting and the last Add tab on this device, read after the page has loaded (null before). */
export function useAddMemory(pathname: string): { rememberAdd: boolean; lastAdd: string | null } {
  const [memory, setMemory] = useState<{ rememberAdd: boolean; lastAdd: string | null }>({ rememberAdd: false, lastAdd: null });
  useEffect(() => {
    noteAddTab(pathname);
    const read = () => {
      let lastAdd: string | null = null;
      try {
        lastAdd = localStorage.getItem(LAST_KEY);
      } catch {
        lastAdd = null;
      }
      setMemory({ rememberAdd: rememberAddOn(), lastAdd });
    };
    read();
    window.addEventListener(CHANGED, read);
    return () => window.removeEventListener(CHANGED, read);
  }, [pathname]);
  return memory;
}
