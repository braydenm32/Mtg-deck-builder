"use client";

import { useState } from "react";
import { showDeckToast } from "@/components/deck/DeckRowActions";
import { PRIMARY } from "@/components/decks/bits";

/**
 * "Share as a picture": asks the server for the recap as a picture (/api/recap/picture) and hands it
 * to the phone's share sheet; where a browser can't share files, it's saved as a download instead.
 * The page renders one <DeckToast /> for the messages.
 */
export function ShareRecap({ period, label }: { period: string; label: string }) {
  const [busy, setBusy] = useState(false);

  async function share() {
    setBusy(true);
    try {
      const res = await fetch(`/api/recap/picture?p=${encodeURIComponent(period)}`);
      if (!res.ok) throw new Error(String(res.status));
      const file = new File([await res.blob()], `${label.toLowerCase().replace(/\s+/g, "-")}-in-cards.png`, { type: "image/png" });
      if (navigator.canShare?.({ files: [file] })) {
        // Closing the share sheet throws; there's nothing to say about that.
        await navigator.share({ files: [file], title: `${label} in cards` }).catch(() => undefined);
      } else {
        const url = URL.createObjectURL(file);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        URL.revokeObjectURL(url);
        showDeckToast({ message: "Saved the picture to your downloads" });
      }
    } catch {
      showDeckToast({ message: "The picture didn’t come through. Try again.", error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" className={`${PRIMARY} min-h-12 w-full rounded-xl text-base sm:w-auto sm:px-6`} disabled={busy} onClick={() => void share()}>
      {busy ? "Making the picture…" : "Share as a picture"}
    </button>
  );
}
