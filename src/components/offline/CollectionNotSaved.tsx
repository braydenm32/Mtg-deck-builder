"use client";

import { dismissCollectionFailed, useCollectionOutbox, type CollectionWrite, type NotSavedReason } from "@/lib/offline/collection-outbox";

const WHY: Record<NotSavedReason, string> = {
  changed: "it was changed on another device first, so this shows it as it is now",
  server: "the app kept failing to save it. Try again later",
  refused: "it couldn’t be done any more",
};

/**
 * Changes to your copies that were kept on this device and then didn't save
 * (src/lib/offline/collection-outbox.ts): each with why, and Dismiss. Hidden when there are none.
 * `match` picks the ones this page is about.
 */
export function CollectionNotSaved({ match }: { match: (w: CollectionWrite) => boolean }) {
  const mine = useCollectionOutbox().failed.filter(match);
  if (!mine.length) return null;
  return (
    <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-panel p-3">
      <p className="min-w-0 text-sm text-danger" role="alert">
        {mine.length === 1 ? "This change didn’t save" : "These changes didn’t save"}: {mine.map((w) => `${w.label} (${WHY[w.reason ?? "refused"]})`).join("; ")}.
      </p>
      <button type="button" className="inline-flex min-h-11 shrink-0 items-center px-3 text-sm text-muted" onClick={() => dismissCollectionFailed(mine.map((w) => w.key))}>
        Dismiss
      </button>
    </div>
  );
}
