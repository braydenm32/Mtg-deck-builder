"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { showDeckToast } from "@/components/deck/DeckRowActions";

/** "Dismiss" under one of Today's news rows: the row goes, and stays gone until there's new news. */
export function DismissNews({ newsKey }: { newsKey: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function dismiss() {
    setBusy(true);
    const res = await fetch("/api/today/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: newsKey }) }).catch(() => undefined);
    setBusy(false);
    if (!res?.ok) return showDeckToast({ message: "That didn’t save. Try again.", error: true });
    router.refresh();
  }
  return (
    <button type="button" disabled={busy} onClick={() => void dismiss()} className="inline-flex min-h-11 items-center px-1 text-sm text-muted hover:text-foreground disabled:opacity-50">
      Dismiss
    </button>
  );
}
