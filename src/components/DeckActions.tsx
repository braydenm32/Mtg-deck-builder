"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { BRACKETS, type Bracket } from "@/lib/deck/bracket";
import { CLAIMING, KIT_FIELDS, KIT_MAX, type DeckKit } from "@/lib/deck/status";
import { currencySymbol, DEFAULT_PRICE_VIEW, convert, toUsd, type PriceView } from "@/lib/money";
import { showDeckToast } from "./deck/DeckRowActions";
import { dropPutBack, readTicks, savePutBack, writeTicks, type PullRow } from "./deck/pull-list";
import { pullChanged, PullSheet } from "./deck/PullSheet";
import { RoleTargets } from "./deck/RoleTargets";
import type { Targets } from "@/lib/deck/build";
import { Sheet } from "./deck/Sheet";
import { QrCode } from "./share/QrCode";
import { Button } from "./ui";

type Status = "idea" | "building" | "built" | "retired";
const STATUSES: { value: Status; label: string; help: string }[] = [
  { value: "idea", label: "Idea", help: "Just a list. Holds none of your copies." },
  { value: "building", label: "Building", help: "Holds the copies placed in it. Rebuilds freely." },
  { value: "built", label: "Built", help: "Sleeved up. Holds its copies; shared-card moves won't rebuild it." },
  { value: "retired", label: "Retired", help: "Taken apart. Keeps the list, releases the copies." },
];

export function DeckActions({
  deckId,
  name,
  status,
  suggestUnowned,
  maxPrice,
  targetBracket,
  prices = DEFAULT_PRICE_VIEW,
  shareToken = null,
  folder = null,
  pinned = false,
  folders = [],
  look = null,
  cut = 0,
  pull = [],
  targets,
  landGuess = 36,
  kit,
}: {
  deckId: number;
  name: string;
  status: Status;
  suggestUnowned: boolean;
  /** US dollars. */
  maxPrice?: number;
  targetBracket: Bracket;
  prices?: PriceView;
  /** The read-only link's key, or null when the deck isn't shared. */
  shareToken?: string | null;
  /** My decks' folder for this deck, whether it's pinned, and the folders other decks use. */
  folder?: string | null;
  pinned?: boolean;
  folders?: string[];
  /** The deck's look ("Full art", "Prefer"), or null when it has none. */
  look?: { label: string; strength: string } | null;
  /** How many cards you cut from the deck, which rebuilds leave out. */
  cut?: number;
  /** The copies the deck holds, by where they live: the put-back list offered before retiring. */
  pull?: PullRow[];
  /** The deck's own role targets (unset ones use the usual template), and the curve's land count for Auto. */
  targets?: Partial<Targets>;
  landGuess?: number;
  /** What the deck is carried in: sleeves, deck box, playmat. */
  kit?: DeckKit;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  /** The note is a rebuild's: it links to the deck's history, which shows what changed. */
  const [rebuilt, setRebuilt] = useState(false);
  const [newName, setNewName] = useState(name);
  const [newFolder, setNewFolder] = useState(folder ?? "");
  const [newKit, setNewKit] = useState<DeckKit>(kit ?? {});
  const kitChanged = KIT_FIELDS.some((f) => (newKit[f.key] ?? "").trim() !== (kit?.[f.key] ?? ""));
  const [buy, setBuy] = useState(suggestUnowned);
  const [price, setPrice] = useState(maxPrice ? String(Math.round(convert(maxPrice, prices) * 100) / 100) : "");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [token, setToken] = useState(shareToken);
  const [qr, setQr] = useState(false);
  /** Retiring a deck that holds copies: first offer the put-back list. */
  const [retiring, setRetiring] = useState<"ask" | "list">();
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const link = token ? `${origin}/s/${token}` : "";

  async function call(label: string, url: string, init: RequestInit) {
    setBusy(label);
    setError(undefined);
    setNote(undefined);
    setRebuilt(false);
    const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
    setBusy(undefined);
    if (!res.ok) {
      setError("That didn't work. Try again.");
      return undefined;
    }
    return res.status === 204 ? {} : res.json();
  }

  async function rebuild() {
    const body: Record<string, unknown> = { suggestUnowned: buy };
    const p = Number.parseFloat(price);
    if (!prices.hide && Number.isFinite(p) && p > 0) body.maxPrice = Math.round(toUsd(p, prices) * 100) / 100;
    const r = await call("rebuild", `/api/decks/${deckId}/rebuild`, { method: "POST", body: JSON.stringify(body) });
    if (r) {
      setNote(r.warnings?.length ? r.warnings.join(" ") : "Rebuilt. Locked and hand-added cards were kept.");
      setRebuilt(true);
      router.refresh();
    }
  }

  async function patch(body: Record<string, unknown>, saved?: string) {
    if (await call("patch", `/api/decks/${deckId}`, { method: "PATCH", body: JSON.stringify(body) })) {
      if (saved) showDeckToast({ message: saved });
      router.refresh();
    }
  }

  function pickStatus(next: Status) {
    if (next === "retired" && CLAIMING.includes(status) && pull.some((r) => !r.basic)) return setRetiring("ask");
    void changeStatus(next);
  }

  /**
   * Save a new status, with Undo. Retiring (or setting back to an idea) lets go of the deck's copies;
   * undoing deals them out again, so say they may not be the same ones.
   */
  async function changeStatus(next: Status) {
    setRetiring(undefined);
    const old = status;
    const store = window.localStorage;
    const pulled = readTicks(store, deckId, "pull");
    // Keep what the put-back list needs on this device before the copies are let go.
    if (next === "retired" && pull.length) savePutBack(store, deckId, pull);
    if (!(await call("patch", `/api/decks/${deckId}`, { method: "PATCH", body: JSON.stringify({ status: next }) }))) return;
    if (next !== "retired") dropPutBack(store, deckId);
    pullChanged();
    const label = STATUSES.find((x) => x.value === next)!.label;
    const releases = CLAIMING.includes(old) && !CLAIMING.includes(next) && pull.some((r) => !r.basic);
    showDeckToast({
      message: releases ? `Saved: ${label}. Undo takes copies back, maybe not the same ones.` : `Saved: ${label}`,
      undo: async () => {
        const res = await fetch(`/api/decks/${deckId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: old }) });
        if (res.ok && old !== "retired") {
          dropPutBack(store, deckId);
          if (pulled.length) writeTicks(store, deckId, "pull", pulled);
          pullChanged();
        }
        return res;
      },
    });
    router.refresh();
  }

  async function copy() {
    const r = await call("copy", `/api/decks/${deckId}/copy`, { method: "POST", body: "{}" });
    if (r?.id) {
      showDeckToast({ message: `Made ${r.name}. It’s an Idea, so it holds none of your copies.` });
      router.push(`/decks/${r.id}`);
    }
  }

  async function share(on: boolean) {
    const r = await call("share", `/api/decks/${deckId}/share`, { method: "POST", body: JSON.stringify({ on }) });
    if (!r) return;
    setToken(r.token);
    if (!on) showDeckToast({ message: "Link turned off. Anyone who had it can’t open the deck now." });
    else if (r.token) void copyLink(`${window.location.origin}/s/${r.token}`, "Link made and copied");
  }

  async function copyLink(url = link, done = "Link copied") {
    const ok = await navigator.clipboard?.writeText(url).then(
      () => true,
      () => false,
    );
    showDeckToast({ message: ok ? done : "Couldn’t copy. Press and hold the link to copy it." });
  }

  async function remove() {
    if (await call("delete", `/api/decks/${deckId}`, { method: "DELETE" })) {
      showDeckToast({ message: `Deleted ${name}`, undo: () => fetch(`/api/decks/${deckId}/undelete`, { method: "POST" }) });
      router.push("/decks");
      router.refresh();
    }
  }

  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <h2 className="font-semibold">Rebuild</h2>
        <p className="text-sm text-muted">Picks the best cards again from what you own. Locked cards and cards you added stay.</p>
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input type="checkbox" className="h-5 w-5 shrink-0" checked={buy} onChange={(e) => setBuy(e.target.checked)} />
          Suggest cards to buy or proxy when my collection is short
        </label>
        {buy && !prices.hide && (
          <label className="flex min-h-11 items-center gap-3 text-sm">
            Skip suggestions over {currencySymbol(prices)}
            <input
              inputMode="decimal"
              className="h-11 w-24 rounded-md border border-line bg-panel px-3 text-base"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder="any"
              aria-label="Maximum price for suggested cards"
            />
          </label>
        )}
        <Button onClick={rebuild} disabled={!!busy} className="min-h-11" variant="secondary">
          {busy === "rebuild" ? "Rebuilding…" : "Rebuild deck"}
        </Button>
        {note && (
          <p className="text-sm text-muted" role="status">
            {note}
            {rebuilt && (
              <>
                {" "}
                <Link href={`/decks/${deckId}/history`} className="-my-3 inline-flex min-h-11 items-center font-medium text-accent">
                  See changes
                </Link>
              </>
            )}
          </p>
        )}
        {cut > 0 && (
          <p className="flex flex-wrap items-center gap-x-1 text-sm text-muted">
            <span>{cut === 1 ? "1 card you cut stays out when you rebuild." : `${cut} cards you cut stay out when you rebuild.`}</span>
            <button
              type="button"
              className="-mx-2 inline-flex min-h-11 shrink-0 items-center px-2 text-sm font-medium text-accent disabled:opacity-50"
              onClick={() => patch({ settings: { cut: [] } }, cut === 1 ? "Let back in. A rebuild may pick it again." : "Let back in. A rebuild may pick them again.")}
              disabled={!!busy}
            >
              Let {cut === 1 ? "it" : "them"} back
            </button>
          </p>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Target bracket</h2>
        <p className="text-sm text-muted">The builder keeps the deck inside this bracket’s card rules, and the To do list warns when the deck goes over. Rebuild to apply a change.</p>
        <select
          className="h-11 w-full rounded-md border border-line bg-panel px-3 sm:w-auto"
          value={targetBracket}
          onChange={(e) => patch({ settings: { targetBracket: Number(e.target.value) } }, `Target saved: Bracket ${e.target.value}. Rebuild to apply it.`)}
          disabled={!!busy}
          aria-label="Target bracket"
        >
          {([1, 2, 3, 4, 5] as const).map((b) => (
            <option key={b} value={b}>
              Bracket {b}: {BRACKETS[b].name}
              {b === 3 ? " (your pods)" : ""}
            </option>
          ))}
        </select>
      </section>

      <RoleTargets key={JSON.stringify(targets ?? {})} deckId={deckId} targets={targets} landGuess={landGuess} />

      <section className="space-y-2">
        <h2 className="font-semibold">Look</h2>
        <p className="text-sm text-muted">
          {look
            ? `Built around ${look.label} (${look.strength.toLowerCase()}), on top of the theme.`
            : "Build around how the cards look, on top of the theme: full art, borderless, an artist you love."}
        </p>
        <Link href={`/decks/${deckId}/look`} className="inline-flex min-h-11 items-center rounded-md border border-line bg-panel px-4 text-sm font-medium hover:bg-background">
          {look ? "Change the look" : "Pick a look"}
        </Link>
      </section>

      <section id="deck-status" className="scroll-mt-28 space-y-2">
        <h2 className="font-semibold">Status</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {STATUSES.map((s) => (
            <label key={s.value} className={`flex min-h-11 cursor-pointer gap-3 rounded-md border p-3 text-sm ${s.value === status ? "border-accent" : "border-line"}`}>
              <input type="radio" name="status" className="mt-0.5 h-5 w-5 shrink-0" checked={s.value === status} onChange={() => pickStatus(s.value)} disabled={!!busy} />
              <span>
                <span className="font-medium">{s.label}</span>
                <span className="block text-muted">{s.help}</span>
              </span>
            </label>
          ))}
        </div>
        {retiring === "ask" && (
          <Sheet title={`Retire ${name}?`} sub="Its copies go back to your collection, free for your other decks. The list stays." onClose={() => setRetiring(undefined)}>
            <button type="button" className="sheet-link text-left" onClick={() => setRetiring("list")}>
              See the put-back list first
            </button>
            <button type="button" className="sheet-link text-left" onClick={() => void changeStatus("retired")}>
              Retire it now
            </button>
          </Sheet>
        )}
        {retiring === "list" && (
          <PullSheet
            deckId={deckId}
            rows={pull}
            mode="back"
            onClose={() => setRetiring(undefined)}
            footer={
              <button type="button" className="sheet-link justify-center font-semibold text-accent" onClick={() => void changeStatus("retired")}>
                Retire it now
              </button>
            }
          />
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Name</h2>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (newName.trim() && newName !== name) patch({ name: newName.trim() }, `Renamed to ${newName.trim()}`);
          }}
        >
          <input className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3" value={newName} onChange={(e) => setNewName(e.target.value)} aria-label="Deck name" />
          <Button variant="secondary" className="min-h-11" disabled={!!busy || newName === name}>
            Save
          </Button>
        </form>
      </section>

      <section className="space-y-2" id="deck-kit">
        <h2 className="font-semibold">Sleeves and box</h2>
        <p className="text-sm text-muted">What this deck is carried in, so you grab the right one. Game night lists it with what to pack.</p>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (kitChanged) patch({ kit: Object.fromEntries(KIT_FIELDS.map((f) => [f.key, (newKit[f.key] ?? "").trim()])) }, "Saved what it's carried in");
          }}
        >
          {KIT_FIELDS.map((f) => (
            <label key={f.key} className="flex items-center gap-3 text-sm">
              <span className="w-20 shrink-0 text-muted">{f.label}</span>
              <input
                className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3 text-base"
                value={newKit[f.key] ?? ""}
                onChange={(e) => setNewKit({ ...newKit, [f.key]: e.target.value })}
                placeholder={f.placeholder}
                maxLength={KIT_MAX}
              />
            </label>
          ))}
          <Button variant="secondary" className="min-h-11" disabled={!!busy || !kitChanged}>
            Save
          </Button>
        </form>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Folder and pin</h2>
        <p className="text-sm text-muted">Keep My decks tidy: a folder groups decks (pick one to see only those), and pinned decks come first.</p>
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input
            type="checkbox"
            className="h-5 w-5 shrink-0"
            checked={pinned}
            onChange={(e) => patch({ pinned: e.target.checked }, e.target.checked ? "Pinned to the top of My decks" : "Unpinned")}
            disabled={!!busy}
          />
          Pin to the top of My decks
        </label>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const f = newFolder.trim();
            if (f !== (folder ?? "")) patch({ folder: f || null }, f ? `Filed in ${f}` : "Taken out of its folder");
          }}
        >
          <input
            className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3"
            value={newFolder}
            onChange={(e) => setNewFolder(e.target.value)}
            placeholder="No folder"
            maxLength={40}
            list={`folders-${deckId}`}
            aria-label="Folder"
          />
          <datalist id={`folders-${deckId}`}>
            {folders.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
          <Button variant="secondary" className="min-h-11" disabled={!!busy || newFolder.trim() === (folder ?? "")}>
            Save
          </Button>
        </form>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Copy</h2>
        <p className="text-sm text-muted">Try a variant without touching this one. The copy has the same list and settings, and starts as an Idea.</p>
        <Button variant="secondary" className="min-h-11" onClick={copy} disabled={!!busy}>
          {busy === "copy" ? "Copying…" : "Copy deck"}
        </Button>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Share</h2>
        <p className="text-sm text-muted">A read-only link to the commander and the list, for a friend or your pod. It shows no notes, prices or where your cards are, and it opens without your password.</p>
        {token ? (
          <>
            <p className="truncate rounded-md border border-line bg-(--panel-2) px-3 py-2.5 font-mono text-xs select-all">{link}</p>
            <div className="flex flex-wrap gap-2">
              <Button className="min-h-11" variant="secondary" onClick={() => void copyLink()} disabled={!!busy}>
                Copy link
              </Button>
              <a href={link} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center rounded-md px-3 text-sm text-muted hover:text-foreground">
                Open it
              </a>
              <button type="button" onClick={() => setQr(true)} className="inline-flex min-h-11 items-center rounded-md px-3 text-sm text-muted hover:text-foreground">
                QR code
              </button>
              <Button variant="secondary" className="min-h-11" onClick={() => void share(false)} disabled={!!busy}>
                {busy === "share" ? "Turning off…" : "Turn the link off"}
              </Button>
            </div>
            {qr && (
              <Sheet title="Read-only link" sub="Someone at the table can point their phone's camera at it to open the list." onClose={() => setQr(false)}>
                <div className="flex justify-center py-2">
                  <QrCode text={link} label="QR code for the read-only link" className="size-60" />
                </div>
              </Sheet>
            )}
          </>
        ) : (
          <Button variant="secondary" className="min-h-11" onClick={() => void share(true)} disabled={!!busy}>
            {busy === "share" ? "Making the link…" : "Make a read-only link"}
          </Button>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Delete</h2>
        <p className="text-sm text-muted">To keep the list but free its cards, set it to Retired instead.</p>
        {confirmDelete ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" className="min-h-11" onClick={remove} disabled={!!busy}>
              Delete for good
            </Button>
            <Button variant="secondary" className="min-h-11" onClick={() => setConfirmDelete(false)}>
              Keep it
            </Button>
          </div>
        ) : (
          <Button variant="secondary" className="min-h-11" onClick={() => setConfirmDelete(true)}>
            Delete deck…
          </Button>
        )}
      </section>
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
    </div>
  );
}
