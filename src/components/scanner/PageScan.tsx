"use client";

/* eslint-disable @next/next/no-img-element -- previews are data: URLs of the flattened cards */
import { useId, useRef, useState } from "react";
import { Sheet } from "@/components/add/Sheet";
import { plural } from "@/components/add/text";
import { Badge, Button, Skeleton } from "@/components/ui";
import { chooseFinish } from "@/scanner/finish";
import type { PageAnswer, PocketAnswer } from "@/scanner/page-scan";
import { ApiError } from "./api";
import { photoForUpload } from "./capture";
import { cue as sound } from "./feedback";
import { ReviewSheet } from "./ReviewSheet";
import { Segmented } from "./Segmented";
import { FINISH_LABEL } from "./text";
import { type Finish, type Printing, printingLabel, type ReviewItem, type ScanResult, type ScanSettings, type SessionEntry } from "./types";

type Pockets = "9" | "12" | "4";

/** What will be added from one pocket: the printing shown, and whether it's ticked. */
interface Pick {
  printing: Printing;
  finish: Finish;
  lang: string;
  confidence: "exact" | "guessed";
  ticked: boolean;
  /** The printing is a guess (the page photo is too small to tell look-alike printings apart). */
  printingGuessed: boolean;
  /** Checked in the review sheet. */
  checked: boolean;
}

/**
 * Scan a whole binder page from one photo: every card on it is found and read, then shown as a grid
 * to check before anything is added. Sure cards come ticked; unsure ones ask, with the same review
 * sheet a single card uses; empty pockets are left out. "Add" sends the ticked cards one by one
 * through the scanner's own add (the collection outbox, want-list ticking, deck cues), and one Undo
 * takes the whole page back out.
 */
export function PageScan({
  open,
  onClose,
  settings,
  where,
  add,
  remove,
  say,
}: {
  open: boolean;
  onClose: () => void;
  settings: ScanSettings;
  /** Where the cards go, as the scan settings say it ("NM · Red binder"). */
  where: string;
  add: (printing: Printing, finish: Finish, confidence: "exact" | "guessed", scan: ScanResult, lang: string) => Promise<SessionEntry>;
  remove: (entry: SessionEntry) => Promise<void>;
  say: (text: string, tone?: "ok" | "danger", undo?: () => void) => void;
}) {
  const ids = useId();
  const takeRef = useRef<HTMLInputElement>(null);
  const chooseRef = useRef<HTMLInputElement>(null);
  const [pockets, setPockets] = useState<Pockets>("9");
  const [reading, setReading] = useState<string | null>(null);
  const [page, setPage] = useState<PageAnswer | null>(null);
  const [picks, setPicks] = useState<(Pick | null)[]>([]);
  const [checking, setChecking] = useState<number | null>(null);
  /** Pockets that asked and were skipped: left out. */
  const [skipped, setSkipped] = useState<ReadonlySet<number>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  // Auto can't watch for foil's shine in a still photo, so a page goes in as non-foil unless the card is only made in foil.
  const finishSetting = settings.finish === "auto" ? "nonfoil" : settings.finish;
  const finishFor = (p: Printing) => chooseFinish(p, finishSetting).finish;

  function reset() {
    setPage(null);
    setPicks([]);
    setSkipped(new Set());
    setChecking(null);
    setError(undefined);
  }

  function close() {
    if (checking !== null) return setChecking(null);
    if (saving) return;
    onClose();
    if (!reading) reset();
  }

  async function read(file: File | undefined) {
    if (!file) return;
    reset();
    setReading(URL.createObjectURL(file));
    try {
      const body = await photoForUpload(file);
      const res = await fetch(`/api/scan/page?pockets=${pockets}`, { method: "POST", headers: { "Content-Type": body.type || "image/jpeg" }, body });
      const answer = (await res.json().catch(() => ({}))) as PageAnswer & { error?: string };
      if (!res.ok) throw new ApiError(answer.error ?? res.statusText);
      setPage(answer);
      setPicks(answer.pockets.map(firstPick));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "No connection. Page scans need one, so try again when it's back.");
    } finally {
      setReading((url) => {
        if (url) URL.revokeObjectURL(url);
        return null;
      });
    }
  }

  function firstPick(p: PocketAnswer): Pick | null {
    const best = p.scan?.best?.printing;
    if (!best || (p.state !== "sure" && p.state !== "guessed")) return null;
    const guessed = p.state === "guessed";
    return { printing: best, finish: finishFor(best), lang: p.scan?.lang ?? best.lang, confidence: guessed ? "guessed" : "exact", ticked: true, printingGuessed: guessed, checked: false };
  }

  const cards = page?.pockets.filter((p) => p.state !== "empty") ?? [];
  const ticked = picks.filter((p) => p?.ticked) as Pick[];
  const toCheck = page?.pockets.filter((p, i) => p.state === "ask" && !picks[i] && !skipped.has(i)).length ?? 0;

  async function addTicked() {
    if (!page) return;
    setSaving(true);
    setError(undefined);
    const added: SessionEntry[] = [];
    const done = new Set<number>();
    try {
      for (const [i, pick] of picks.entries()) {
        if (!pick?.ticked) continue;
        const scan = page.pockets[i].scan!;
        added.push(await add(pick.printing, pick.finish, pick.confidence, scan, pick.lang));
        done.add(i);
      }
    } catch (e) {
      setSaving(false);
      const why = e instanceof Error ? e.message : String(e);
      if (!added.length) return setError(`Not saved: ${why}. Try again.`);
      // Some went in: keep the page open on the rest, and say what did.
      setPicks((list) => list.map((p, i) => (p && done.has(i) ? { ...p, ticked: false } : p)));
      say(`Saved ${plural(added.length, "card", "cards")} from the page; the rest didn't save (${why})`, "danger", undoAll(added));
      return;
    }
    setSaving(false);
    if (settings.sound) sound(added.some((e) => e.cue) ? "wanted" : "added");
    const kept = added.some((e) => e.waitKeys);
    const wanted = added.reduce((n, e) => n + (e.wanted ? 1 : 0), 0);
    const needed = added.filter((e) => e.cue?.decks.length).length;
    const extra = [wanted ? `${wanted} off your want list` : "", needed ? `${plural(needed, "card", "cards")} a deck needs` : ""].filter(Boolean).join(" · ");
    say(`${kept ? "No connection, so kept on this device:" : "Saved"} ${plural(added.length, "card", "cards")} from the page${extra ? ` · ${extra}` : ""}`, "ok", undoAll(added));
    onClose();
    reset();
  }

  function undoAll(entries: SessionEntry[]) {
    return () => {
      (async () => {
        // Newest first, one at a time, like taking each card back out by hand.
        for (const e of [...entries].reverse()) await remove(e);
      })().then(
        () => say(`Took the page's ${plural(entries.length, "card", "cards")} back out`),
        (e) => say(`Couldn't undo all of the page: ${e instanceof Error ? e.message : String(e)}`, "danger"),
      );
    };
  }

  const checkingPocket = checking === null ? null : page?.pockets[checking];
  const reviewItem: ReviewItem | null =
    checkingPocket?.scan && checking !== null
      ? {
          key: `page-${checking}`,
          // The printing already chosen for this pocket comes first, so the sheet opens on it.
          scan: picks[checking] ? withBest(checkingPocket.scan, picks[checking]!.printing) : checkingPocket.scan,
          preview: checkingPocket.preview,
        }
      : null;

  const title = checkingPocket ? `Row ${checkingPocket.row + 1}, card ${checkingPocket.col + 1}` : "Scan a binder page";

  return (
    <Sheet open={open} onClose={close} title={title}>
      {reviewItem && checking !== null ? (
        <ReviewSheet
          key={reviewItem.key}
          item={reviewItem}
          settings={{ ...settings, finish: finishSetting }}
          verb="Choose"
          queued={Math.max(0, toCheck - (picks[checking] ? 0 : 1))}
          onAdd={async (printing, finish, lang) => {
            const at = checking;
            setPicks((list) => list.map((p, i) => (i === at ? { printing, finish, lang, confidence: "exact", ticked: true, printingGuessed: false, checked: true } : p)));
            // On to the next pocket that asks, as the review sheet does for a pile.
            const next = page!.pockets.findIndex((p, i) => i !== at && p.state === "ask" && !picks[i] && !skipped.has(i));
            setChecking(next >= 0 ? next : null);
          }}
          onSkip={() => {
            const at = checking;
            setPicks((list) => list.map((p, i) => (i === at && p ? { ...p, ticked: false } : p)));
            if (!picks[at]) setSkipped((s) => new Set(s).add(at));
            setChecking(null);
          }}
        />
      ) : (
        <div className="space-y-4">
          <p className="-mt-1 text-sm text-muted">
            {FINISH_LABEL[finishSetting]}
            {settings.finish === "auto" ? " (Auto can't see foil in a photo)" : ""} · {where}
          </p>

          {!page && !reading && (
            <>
              <div className="space-y-1">
                <p id={`${ids}-pockets`} className="text-sm font-medium text-muted">
                  Cards on the page
                </p>
                <Segmented
                  name={`${ids}-pockets`}
                  labelledBy={`${ids}-pockets`}
                  value={pockets}
                  onChange={(v) => setPockets(v as Pockets)}
                  options={[
                    { value: "9", label: "9 (3 × 3)" },
                    { value: "12", label: "12 (4 × 3)" },
                    { value: "4", label: "4 (2 × 2)" },
                  ]}
                />
              </div>
              <p className="text-sm text-muted">
                Lay the page flat, fill the photo with it and keep glare off the cards. Every card shows here to check before anything is added.
              </p>
              <div className="grid gap-2">
                <Button className="min-h-12 text-base" onClick={() => takeRef.current?.click()} data-autofocus>
                  Take a photo
                </Button>
                <Button variant="secondary" className="min-h-12 text-base" onClick={() => chooseRef.current?.click()}>
                  Choose a photo
                </Button>
              </div>
            </>
          )}

          {reading && (
            <div className="space-y-3" aria-live="polite">
              <p className="text-sm font-medium">Reading the page… this takes a few seconds a card.</p>
              <PocketGrid cols={pockets === "12" ? 4 : pockets === "4" ? 2 : 3}>
                {Array.from({ length: Number(pockets) }, (_, i) => (
                  <Skeleton key={i} className="aspect-[63/88] w-full" />
                ))}
              </PocketGrid>
            </div>
          )}

          {page && !page.found && (
            <div className="space-y-3">
              <p className="text-sm">
                Couldn&apos;t find {plural(page.cols * page.rows, "card", "cards")} in a grid in that photo. Try again with the whole page in the photo, straight on, without glare, and
                check the number of cards on the page.
              </p>
              <Button variant="secondary" className="min-h-12 w-full text-base" onClick={reset}>
                Try another photo
              </Button>
            </div>
          )}

          {page?.found && (
            <>
              <p className="text-sm text-muted">
                {plural(cards.length, "card", "cards")} found
                {toCheck > 0 && (
                  <>
                    {" · "}
                    <span className="font-medium text-warn">{toCheck} to check</span>
                  </>
                )}
                . Tap a card to change it; untick one to leave it out.
              </p>
              <PocketGrid cols={page.cols}>
                {page.pockets.map((p, i) => (
                  <Pocket
                    key={`${p.row}-${p.col}`}
                    pocket={p}
                    pick={picks[i]}
                    skipped={skipped.has(i)}
                    onOpen={() => setChecking(i)}
                    onTick={(on) => setPicks((list) => list.map((x, j) => (j === i && x ? { ...x, ticked: on } : x)))}
                  />
                ))}
              </PocketGrid>
              {error && (
                <p className="rounded-lg bg-danger-bg p-3 text-sm text-danger" role="alert">
                  {error}
                </p>
              )}
              <div className="grid grid-cols-[1fr_2fr] gap-2">
                <Button variant="secondary" className="min-h-12 text-base" onClick={reset} disabled={saving}>
                  New photo
                </Button>
                <Button className="min-h-12 text-base" onClick={addTicked} disabled={saving || ticked.length === 0}>
                  {saving ? "Saving…" : ticked.length ? `Add ${plural(ticked.length, "card", "cards")}` : "Add"}
                </Button>
              </div>
            </>
          )}

          {error && !page && (
            <p className="rounded-lg bg-danger-bg p-3 text-sm text-danger" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      <input ref={takeRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => (read(e.target.files?.[0]), (e.target.value = ""))} />
      <input ref={chooseRef} type="file" accept="image/*" hidden onChange={(e) => (read(e.target.files?.[0]), (e.target.value = ""))} />
    </Sheet>
  );
}

function PocketGrid({ cols, children }: { cols: number; children: React.ReactNode }) {
  return (
    <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {children}
    </div>
  );
}

/** One pocket: the card as photographed, its name and printing, a tick, or what it asks. */
function Pocket({ pocket, pick, skipped, onOpen, onTick }: { pocket: PocketAnswer; pick: Pick | null; skipped: boolean; onOpen: () => void; onTick: (on: boolean) => void }) {
  if (pocket.state === "empty") {
    return (
      <div className="grid aspect-[63/88] w-full place-items-center rounded-md border border-dashed border-line text-xs text-muted" aria-label={`Row ${pocket.row + 1}, card ${pocket.col + 1}: empty`}>
        Empty
      </div>
    );
  }
  const name = pick?.printing.name ?? pocket.scan?.best?.printing.name ?? pocket.scan?.name?.name ?? "Not read";
  const where = `Row ${pocket.row + 1}, card ${pocket.col + 1}`;
  return (
    <div className="relative min-w-0">
      <button
        type="button"
        onClick={onOpen}
        className={`block w-full min-w-0 rounded-md text-left ${pick?.ticked ? "" : "opacity-80"}`}
        aria-label={`${where}: ${name}${pick?.ticked ? ", ticked" : pick || skipped ? ", left out" : ", check it"}. Change`}
      >
        {pocket.preview ? (
          <img src={pocket.preview} alt="" className={`aspect-[63/88] w-full rounded-md bg-skeleton object-cover ${pick?.ticked ? "ring-2 ring-ok" : pick || skipped ? "" : "ring-2 ring-warn"}`} />
        ) : (
          <Skeleton className="aspect-[63/88] w-full" />
        )}
        <span className="mt-1 block truncate text-xs font-medium">{name}</span>
        <span className="flex min-h-5 flex-wrap items-center gap-1">
          {skipped && !pick ? (
            <Badge>Left out</Badge>
          ) : !pick ? (
            <Badge tone="warn">Check</Badge>
          ) : (
            <>
              <span className="text-xs text-muted">{printingLabel(pick.printing)}</span>
              {pick.printingGuessed && <Badge>Printing guessed</Badge>}
            </>
          )}
        </span>
      </button>
      {pick && (
        <label className="absolute top-0 right-0 grid h-11 w-11 cursor-pointer place-items-center" aria-label={`Add ${name}`}>
          <input type="checkbox" checked={pick.ticked} onChange={(e) => onTick(e.target.checked)} className="h-5 w-5 accent-accent" />
        </label>
      )}
    </div>
  );
}

/** The scan with `printing` as its best guess, so the review sheet opens on the printing already chosen. */
function withBest(scan: ScanResult, printing: Printing): ScanResult {
  if (scan.best?.printing.scryfallId === printing.scryfallId) return scan;
  const known = scan.candidates.find((c) => c.printing.scryfallId === printing.scryfallId);
  const best = known ?? { printing, score: 1 };
  return { ...scan, best: best as ScanResult["best"], candidates: [best as NonNullable<ScanResult["best"]>, ...scan.candidates.filter((c) => c.printing.scryfallId !== printing.scryfallId)] };
}
