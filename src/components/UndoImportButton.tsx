"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { UndoPreview } from "@/lib/collection/import";
import { Sheet } from "./add/Sheet";
import { cap, cardsFrom, plural, someNames } from "./add/text";
import { Button } from "./ui";

/**
 * Undo an import, with a review step: a quiet button opens a sheet that says exactly what will
 * happen (asked of the server as it opens: what the import changed, and which of those cards have
 * changed since), and nothing changes until it's confirmed there.
 */
export function UndoImportButton({ batchId, label, when }: { batchId: number; label: string; when?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** What Undo would do, once the server has said; null when it couldn't be asked. */
  const [preview, setPreview] = useState<UndoPreview | null>();

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPreview(undefined);
    fetch(`/api/import/${batchId}/undo`)
      .then((r) => (r.ok ? (r.json() as Promise<UndoPreview>) : null))
      .catch(() => null)
      .then((p) => live && setPreview(p));
    return () => {
      live = false;
    };
  }, [open, batchId]);

  async function undo() {
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch(`/api/import/${batchId}/undo`, { method: "POST" });
      if (!res.ok) {
        setError(`Not undone: ${(await res.json().catch(() => null))?.error ?? `error ${res.status}`}`);
        return;
      }
      setOpen(false);
      // The page comes back marked "Undone", with the time and anything left as it was.
      router.refresh();
    } catch {
      setError("Not undone: couldn't reach the app. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const before = when ? ` before ${when}` : " before this import";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium text-muted hover:bg-background hover:text-foreground"
      >
        Undo this import…
      </button>
      <Sheet open={open} onClose={() => !busy && setOpen(false)} title="Undo this import?">
        <div className="space-y-4 text-sm">
          {preview === undefined ? (
            <p className="text-muted" role="status">
              Checking what it changed…
            </p>
          ) : preview?.kind === "changes" ? (
            <>
              <p>
                {preview.undo
                  ? `This undoes what the import did to ${cardsFrom(label)}: ${plural(preview.undo, "change", "changes")}. Copies it added come out, and counts it changed or cards it removed go back as they were.`
                  : `Nothing the import did is left to undo: the cards it changed have all changed again since.`}
              </p>
              {preview.kept > 0 && (
                <p className="rounded-lg bg-warn-bg p-3 text-warn">
                  {preview.kept === 1 ? "1 card you changed after the import stays" : `${preview.kept.toLocaleString("en-AU")} cards you changed after the import stay`} as{" "}
                  {preview.kept === 1 ? "it is" : "they are"}: {someNames(preview.names, preview.kept)}.
                </p>
              )}
            </>
          ) : (
            <>
              <p>
                {cap(cardsFrom(label))} go back to exactly how they were{before}.
              </p>
              {preview && preview.since > 0 && (
                <p className="rounded-lg bg-warn-bg p-3 text-warn">
                  That also undoes what you changed since on {preview.since === 1 ? "1 of those cards" : `${preview.since.toLocaleString("en-AU")} of those cards`}: moves, counts, tags and
                  sales go back to how they were{before}.
                </p>
              )}
            </>
          )}
          <p className="text-muted">Cards you scanned, typed in or imported from other apps aren&apos;t touched. You can import the file again afterwards.</p>
          {error && (
            <p className="rounded-lg bg-danger-bg p-3 text-danger" role="alert">
              {error}
            </p>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant="secondary" className="min-h-12 text-base" onClick={() => setOpen(false)} disabled={busy} data-autofocus>
              Keep it
            </Button>
            <button
              type="button"
              onClick={undo}
              disabled={busy || preview === undefined}
              className="inline-flex min-h-12 items-center justify-center rounded-md border border-danger/50 bg-danger-bg px-4 text-base font-medium text-danger hover:border-danger disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? "Undoing…" : "Undo import"}
            </button>
          </div>
        </div>
      </Sheet>
    </>
  );
}
