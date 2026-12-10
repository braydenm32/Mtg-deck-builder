"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";

type Progress = { stage: string; rows: number };
type State = { lastSync?: string; runningSince?: string; error?: string; progress?: Progress; paused?: boolean };

/** Runs in a row that stop without getting any further before we give up and say so. */
const MAX_STUCK = 3;

const STAGES: Record<string, string> = {
  oracle_cards: "cards",
  default_cards: "printings",
  finish: "prices and looks",
  art_tags: "art tags",
};

/** "printings, 40,000 so far" */
function progressText(p?: Progress): string | undefined {
  if (!p) return undefined;
  const stage = STAGES[p.stage] ?? p.stage;
  return p.rows > 0 && (p.stage === "oracle_cards" || p.stage === "default_cards") ? `${stage}, ${p.rows.toLocaleString("en-AU")} so far` : stage;
}

const mark = (p?: Progress) => (p ? `${p.stage}:${p.rows}` : "");

/**
 * Downloads Scryfall's card data from inside the app (POST /api/cards/sync), then reloads the page
 * once it's in. The server downloads in runs of a few minutes; when one stops part way, this starts
 * the next, which carries on where it stopped. With `auto`, the first visit starts the download by
 * itself (first run), so nobody needs a command line.
 */
export function CardDataDownload({ initial, auto = false, label = "Download card data" }: { initial: State; auto?: boolean; label?: string }) {
  const router = useRouter();
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(!!initial.runningSince);
  const autoStarted = useRef(false);
  /** Where the download was when this page last started a run, and how many runs since got no further. */
  const lastStart = useRef<string | undefined>(undefined);
  const stuck = useRef(0);

  const post = useCallback(async () => {
    const res = await fetch("/api/cards/sync", { method: "POST" }).catch(() => undefined);
    return !!res && (res.ok || res.status === 409);
  }, []);

  const start = useCallback(async () => {
    setBusy(true);
    stuck.current = 0;
    lastStart.current = undefined;
    setState((s) => ({ ...s, error: undefined }));
    if (!(await post())) {
      setBusy(false);
      setState((s) => ({ ...s, error: "Couldn’t reach the app. Check your connection and try again." }));
    }
  }, [post]);

  useEffect(() => {
    if (auto && !autoStarted.current && !initial.runningSince && !initial.lastSync) {
      autoStarted.current = true;
      void start();
    }
  }, [auto, initial.runningSince, initial.lastSync, start]);

  // While downloading, check every few seconds: show how far it's got, start the next run when one
  // stops part way, and reload the page once it's all in.
  useEffect(() => {
    if (!busy) return;
    let checking = false;
    const t = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const next: State | undefined = await fetch("/api/cards/sync", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : undefined))
          .catch(() => undefined);
        if (!next) return;
        setState(next);
        if (next.runningSince) return;
        // A run that failed outright: say why rather than trying again and again.
        if (next.paused && !next.error) {
          const at = mark(next.progress);
          stuck.current = at === lastStart.current ? stuck.current + 1 : 0;
          lastStart.current = at;
          if (stuck.current < MAX_STUCK && (await post())) return;
          setBusy(false);
          setState({ ...next, error: `the download keeps stopping at ${progressText(next.progress) ?? "the same place"}. Try again later.` });
          return;
        }
        setBusy(false);
        if (!next.error) router.refresh();
      } finally {
        checking = false;
      }
    }, 4000);
    return () => clearInterval(t);
  }, [busy, post, router]);

  const where = progressText(state.progress);
  if (busy) {
    return (
      <span role="status" className="inline-flex items-center gap-2 text-sm text-muted">
        <span aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent" />
        <span>
          Downloading card data from Scryfall{where ? ` (${where})` : ""}. This takes a few minutes; the page updates by itself.
        </span>
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button type="button" onClick={start}>
        {state.paused ? "Carry on downloading" : label}
      </Button>
      {state.error ? (
        <span className="text-sm text-danger">The last download failed: {state.error}</span>
      ) : (
        state.paused && where && <span className="text-sm text-muted">Stopped part way, at {where}. It carries on from there.</span>
      )}
    </span>
  );
}
