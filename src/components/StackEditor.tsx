"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { FAVOURITE, isFavouriteTag } from "@/lib/collection/binder";
import { TAG_MAX_LENGTH, TAGS_PER_STACK } from "@/lib/collection/limits";
import { readdRequest } from "@/lib/collection/readd";
import type { Place } from "@/lib/collection/locations";
import { convert, currencySymbol, DEFAULT_PRICE_VIEW, toUsd, type PriceView } from "@/lib/money";
import { cancelCollectionWrite, sendOrQueue, stackOf, useCollectionOutbox, type NewCollectionWrite } from "@/lib/offline/collection-outbox";
import { CorrectSheet, type CopyChange } from "./collection/CorrectSheet";
import { CollectionNotSaved } from "./offline/CollectionNotSaved";
import { MoveSheet } from "./MoveSheet";
import { money } from "./ui";

export type Stack = {
  id: number;
  printingId: string;
  quantity: number;
  finish: string;
  condition: string;
  lang: string;
  location: string;
  altered: boolean;
  signed: boolean;
  misprint: boolean;
  proxy: boolean;
  purchasePrice: number | null;
  setCode: string;
  setName: string;
  collectorNumber: string;
  unitPrice: number | null;
  source: string;
  printingConfidence: string;
  matchNote: string;
  /** Your own labels; "trade" puts the stack on the for-trade list, "favourite" on the favourites shelf. */
  tags?: string[];
  /** When the stack last changed (null on a database from before that was kept): sent with each change, see save(). */
  updatedAt?: string | null;
};

const FINISH: Record<string, string> = { nonfoil: "Non-foil", foil: "Foil", etched: "Etched" };

const isTradeTag = (t: string) => t.trim().toLowerCase() === "trade";
/** The two tags with a line of their own in a stack's menu (the for-trade list, the favourites shelf). */
const isListTag = (t: string) => isTradeTag(t) || isFavouriteTag(t);
const tagLabel = (t: string) => (isTradeTag(t) ? "For trade" : isFavouriteTag(t) ? "Favourite" : t);

/**
 * Edit quantities of owned stacks. Removing a stack can be undone.
 *
 * The stepper stops at 1, Remove lives behind "⋯" (a sheet, away from the stepper), and every
 * change says it saved. Copies can move to another box or binder (`places` are the ones you
 * already have), and a stack with no home gets a button for it.
 */
export function StackEditor({
  stacks,
  prices = DEFAULT_PRICE_VIEW,
  places = [],
  name = "",
}: {
  stacks: Stack[];
  prices?: PriceView;
  places?: Place[];
  /** The card's name, for the list of its printings when correcting copies. */
  name?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<number>();
  /** The stack just removed, and the decks that lost a copy of it (Undo gives it back to them). */
  const [removed, setRemoved] = useState<{ stack: Stack; decks: number[] }>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [menu, setMenu] = useState<Stack>();
  const [moving, setMoving] = useState<Stack>();
  const [paying, setPaying] = useState<Stack>();
  const [paid, setPaid] = useState("");
  const [tagging, setTagging] = useState<Stack>();
  const [tagText, setTagText] = useState("");
  const [tagProblem, setTagProblem] = useState<string>();
  const [correcting, setCorrecting] = useState<Stack>();
  /** Copies just corrected: the stack they're in now, and how to put them back (Undo). */
  const [corrected, setCorrected] = useState<{ to: number; count: number; before: Record<string, unknown>; text: string }>();
  const [selling, setSelling] = useState<Stack>();
  const [sellCount, setSellCount] = useState(1);
  const [sellPrice, setSellPrice] = useState("");
  const [sellNote, setSellNote] = useState("");

  const label = (s: Stack) => `${s.setCode.toUpperCase()} #${s.collectorNumber}`;

  /**
   * Every change to a stack goes through here, one at a time per stack, in the order made. Each says
   * which version of the stack it was made on (`seen`: its updatedAt on this page), so the server can
   * turn down a count, tags or price when the stack has changed on another device since. This
   * device's own earlier changes don't count: the outbox moves `seen` on past them as each one lands
   * (src/lib/offline/collection-outbox.ts), which is why they have to go in order.
   */
  const latest = useRef(stacks);
  latest.current = stacks;
  const lines = useRef(new Map<number, Promise<unknown>>());
  function save(s: Stack, w: Omit<NewCollectionWrite, "body"> & { body: Record<string, unknown> }) {
    const prev = lines.current.get(s.id) ?? Promise.resolve();
    const run = prev.then(() => {
      const at = (latest.current.find((x) => x.id === s.id) ?? s).updatedAt;
      return sendOrQueue(at === undefined ? w : { ...w, body: { ...w.body, seen: at ?? "" } });
    });
    lines.current.set(
      s.id,
      run.catch(() => undefined),
    );
    return run;
  }
  /** The stack changed on another device first: say so, and show it as it is now. */
  const CHANGED = "That wasn’t saved: these copies were changed on another device first. This shows them as they are now.";
  const turnedDown = (r: Awaited<ReturnType<typeof sendOrQueue>>) => !r.queued && r.status === 409;
  // Changes made with no connection wait on this device (src/lib/offline/collection-outbox.ts).
  const mine = (w: { url: string }) => stacks.some((s) => stackOf(w.url) === s.id);
  const outbox = useCollectionOutbox();
  const waiting = outbox.queue.filter(mine);
  const notSaved = outbox.failed.filter(mine);
  const WAIT_NOTE = "Saved on this device. It goes through when you’re back online.";
  /** A stack as the waiting changes leave it: the last copy count asked for shows, so + and − carry on from it. */
  const shown = (s: Stack): Stack => {
    const last = waiting.filter((w) => w.url === `/api/collection/items/${s.id}` && typeof (w.body as { quantity?: unknown })?.quantity === "number").pop();
    return last ? { ...s, quantity: (last.body as { quantity: number }).quantity } : s;
  };

  /**
   * Copy counts tapped with + and − show straight away and every tap counts: the next tap carries on
   * from the count on screen, not from the page (which only catches up when its refresh lands). One
   * save per stack is out at a time; taps made meanwhile go in the next one.
   */
  const [counts, setCounts] = useState<Record<number, number>>({});
  const countsRef = useRef<Record<number, number>>({});
  const sending = useRef(new Set<number>());
  const setCount = (id: number, n: number | undefined) => {
    const next = { ...countsRef.current };
    if (n === undefined) delete next[id];
    else next[id] = n;
    countsRef.current = next;
    setCounts(next);
  };
  const withCount = (s: Stack): Stack => (counts[s.id] === undefined ? s : { ...s, quantity: counts[s.id] });
  // A change kept on this device that then wasn't saved: the count shown is the page's again.
  useEffect(() => {
    for (const w of notSaved) {
      const id = stackOf(w.url);
      if (id !== undefined && !sending.current.has(id) && countsRef.current[id] !== undefined) setCount(id, undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notSaved.length]);
  // Once the page (after its refresh) shows the count asked for, the count is the page's again.
  useEffect(() => {
    for (const s of stacks) if (countsRef.current[s.id] === shown(s).quantity && !sending.current.has(s.id)) setCount(s.id, undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stacks, waiting.length]);

  function step(s: Stack, by: number) {
    const from = countsRef.current[s.id] ?? shown(s).quantity;
    const to = Math.max(1, Math.min(1000, from + by));
    if (to === from) return;
    setCount(s.id, to);
    void sendCount(s);
  }

  async function sendCount(s: Stack) {
    if (sending.current.has(s.id)) return;
    sending.current.add(s.id);
    setError(undefined);
    setSaved(undefined);
    let sent: number | undefined;
    let ok = true;
    let changed = false;
    let queued = false;
    try {
      while (countsRef.current[s.id] !== undefined && countsRef.current[s.id] !== sent) {
        const quantity: number = countsRef.current[s.id];
        sent = quantity;
        const r = await save(s, { label: `${quantity} of ${label(s)}`, url: `/api/collection/items/${s.id}`, method: "PATCH", body: { quantity } });
        if (r.queued) queued = true;
        else if (!r.ok) {
          ok = false;
          changed = turnedDown(r);
          break;
        }
      }
    } finally {
      sending.current.delete(s.id);
    }
    if (!ok) {
      setCount(s.id, undefined);
      setError(changed ? CHANGED : "Couldn't save that change.");
      router.refresh();
      return;
    }
    if (queued) return setSaved(WAIT_NOTE);
    if (sent !== undefined) setSaved(`Saved: ${sent} of ${s.setCode.toUpperCase()} #${s.collectorNumber}.`);
    router.refresh();
  }

  async function setQty(s: Stack, quantity: number) {
    setBusy(s.id);
    setError(undefined);
    setSaved(undefined);
    setMenu(undefined);
    const r = await save(s, {
      label: quantity === 0 ? `Remove ${label(s)}` : `${quantity} of ${label(s)}`,
      url: `/api/collection/items/${s.id}`,
      method: "PATCH",
      body: { quantity },
    });
    setBusy(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (turnedDown(r)) return (setError(CHANGED), router.refresh());
    if (!r.ok) return setError("Couldn't save that change.");
    if (quantity === 0) {
      const decks = (r.answer as { decks?: unknown } | undefined)?.decks;
      setRemoved({ stack: s, decks: Array.isArray(decks) ? decks.filter((d): d is number => typeof d === "number") : [] });
    } else setSaved(`Saved: ${quantity} of ${s.setCode.toUpperCase()} #${s.collectorNumber}.`);
    router.refresh();
  }

  async function move(s: Stack, location: string, count: number) {
    setError(undefined);
    setSaved(undefined);
    const r = await save(s, {
      label: `Move ${count === 1 ? "1 copy" : `${count} copies`} of ${label(s)} to ${location || "no box"}`,
      url: `/api/collection/items/${s.id}`,
      method: "PATCH",
      body: { location, moveQuantity: count < s.quantity ? count : undefined },
    });
    setMoving(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (!r.ok) return setError("Couldn't move them. Try again.");
    setSaved(`Moved ${count === 1 ? (s.quantity === 1 ? "it" : "1 copy") : `${count} copies`} to ${location}.`);
    router.refresh();
  }

  /** Save what each copy cost, typed in your currency and kept in US dollars. Empty forgets it. */
  async function savePaid(s: Stack) {
    const n = Number.parseFloat(paid.replace(/[^0-9.]/g, ""));
    const usd = paid.trim() === "" ? null : Number.isFinite(n) && n >= 0 ? toUsd(n, prices) : undefined;
    if (usd === undefined) return setError("That isn't a price. Type a number, like 4.50.");
    setBusy(s.id);
    setError(undefined);
    const r = await save(s, {
      label: usd == null ? `Forget what you paid for ${label(s)}` : `Paid ${money(usd, prices)} each for ${label(s)}`,
      url: `/api/collection/items/${s.id}`,
      method: "PATCH",
      body: { purchasePrice: usd },
    });
    setBusy(undefined);
    setPaying(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (turnedDown(r)) return (setError(CHANGED), router.refresh());
    if (!r.ok) return setError("Couldn't save that. Try again.");
    setSaved(usd == null ? "Forgot what you paid." : `Saved: paid ${money(usd, prices)} each.`);
    router.refresh();
  }

  /** Save a stack's tags, typed as a comma-separated list. */
  async function saveTags(s: Stack, tags: string[]) {
    setBusy(s.id);
    setError(undefined);
    const r = await save(s, { label: `Tags on ${label(s)}`, url: `/api/collection/items/${s.id}`, method: "PATCH", body: { tags } });
    setBusy(undefined);
    setTagging(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (turnedDown(r)) return (setError(CHANGED), router.refresh());
    if (!r.ok) return setError("Couldn't save the tags. Try again.");
    // A tap on "for trade" or "favourite" changes that one tag: say what it did, not the whole list.
    const before = s.tags ?? [];
    const own = (list: string[]) => list.filter((t) => !isListTag(t)).join();
    const wasTrade = before.some(isTradeTag);
    const isTrade = tags.some(isTradeTag);
    const wasFavourite = before.some(isFavouriteTag);
    const isFavourite = tags.some(isFavouriteTag);
    const onlyLists = own(tags) === own(before);
    setSaved(
      onlyLists && isTrade !== wasTrade
        ? isTrade
          ? "On your for-trade list."
          : "Off your for-trade list."
        : onlyLists && isFavourite !== wasFavourite
          ? isFavourite
            ? "Added to your favourites."
            : "Taken off your favourites."
          : tags.length
            ? `Tagged ${tags.map(tagLabel).join(", ")}.`
            : "Tags cleared.",
    );
    router.refresh();
  }

  /** Sell copies: they leave the collection, and the sale goes in the activity log with its price. */
  async function sell(s: Stack) {
    const n = Number.parseFloat(sellPrice.replace(/[^0-9.]/g, ""));
    const usd = sellPrice.trim() === "" ? null : Number.isFinite(n) && n >= 0 ? toUsd(n, prices) : undefined;
    if (usd === undefined) return setError("That isn't a price. Type a number, like 4.50, or leave it empty.");
    setBusy(s.id);
    setError(undefined);
    const r = await save(s, {
      label: `Sell ${sellCount} of ${label(s)}`,
      url: `/api/collection/items/${s.id}/sell`,
      method: "POST",
      body: { count: sellCount, priceUsd: usd, note: sellNote },
    });
    setBusy(undefined);
    setSelling(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (!r.ok) return setError("Couldn't record the sale. Try again.");
    setSaved(`Sold ${sellCount === 1 ? "1 copy" : `${sellCount} copies`}${usd != null ? ` at ${money(usd, prices)} each` : ""}. It's in the activity log.`);
    router.refresh();
  }

  /** Correct what copies are (printing, finish, condition, language, proxy); Undo sends it back. */
  async function correct(s: Stack, change: CopyChange, count: number) {
    setError(undefined);
    setSaved(undefined);
    setCorrected(undefined);
    const some = count < s.quantity ? count : undefined;
    const copies = count === 1 ? "1 copy" : `${count} copies`;
    const r = await save(s, { label: `Correct ${copies} of ${label(s)}`, url: `/api/collection/items/${s.id}`, method: "PATCH", body: { change, count: some } });
    setCorrecting(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (turnedDown(r)) return (setError(CHANGED), router.refresh());
    if (!r.ok) return setError("Couldn't save that correction. Try again.");
    const a = r.answer as { id?: number; changed?: number; before?: Record<string, unknown> } | undefined;
    if (a?.id && a.before && a.changed) setCorrected({ to: a.id, count: a.changed, before: a.before, text: `Corrected ${a.changed === 1 ? "1 copy" : `${a.changed} copies`} of ${label(s)}.` });
    else setSaved("Saved.");
    router.refresh();
  }

  /** Undo a correction: the same change the other way, on the stack the copies are in now. */
  async function undoCorrect() {
    if (!corrected) return;
    const { to, count, before } = corrected;
    setCorrected(undefined);
    const r = await sendOrQueue({ label: "Undo a correction", url: `/api/collection/items/${to}`, method: "PATCH", body: { change: before, count } });
    if (r.queued) return setSaved(WAIT_NOTE);
    if (!r.ok) return setError("Couldn't undo.");
    setSaved("Put back as they were.");
    router.refresh();
  }

  /** Put a removed stack back as it was (all it carried but its added date), and give its decks their copy again. */
  async function undo() {
    if (!removed) return;
    const { stack: s, decks } = removed;
    const r = await sendOrQueue({
      label: `Put back ${s.quantity}× ${label(s)}`,
      url: "/api/collection/items",
      method: "POST",
      body: readdRequest(s, decks),
    });
    setRemoved(undefined);
    if (r.queued) return setSaved(WAIT_NOTE);
    if (!r.ok) return setError("Couldn't undo.");
    setSaved(`Put back ${s.quantity}× ${s.setCode.toUpperCase()} #${s.collectorNumber}.`);
    router.refresh();
  }

  return (
    <div className="space-y-2">
      {removed && (
        <div className="flex min-h-12 items-center justify-between gap-3 rounded-xl bg-warn-bg px-3 text-sm text-warn" role="status">
          <span>
            Removed {removed.stack.quantity}× {removed.stack.setCode.toUpperCase()} #{removed.stack.collectorNumber}.
          </span>
          <button className="min-h-11 px-2 font-semibold underline" onClick={undo}>
            Undo
          </button>
        </div>
      )}
      {corrected && (
        <div className="flex min-h-12 items-center justify-between gap-3 rounded-xl bg-(--panel-2) px-3 text-sm" role="status">
          <span>{corrected.text}</span>
          <button className="min-h-11 px-2 font-semibold underline" onClick={undoCorrect}>
            Undo
          </button>
        </div>
      )}
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <CollectionNotSaved match={mine} />
      {waiting.length > 0 && (
        <section className="space-y-1 rounded-xl border border-line bg-panel p-3" aria-label="Waiting to send">
          <p className="text-sm font-semibold">Waiting to send</p>
          <ul className="text-sm">
            {waiting.map((w) => (
              <li key={w.key} className="flex min-h-11 items-center justify-between gap-2">
                <span className="min-w-0 truncate text-muted">{w.label}</span>
                <button type="button" className="inline-flex min-h-11 shrink-0 items-center px-2 text-sm font-medium text-accent" onClick={() => cancelCollectionWrite(w.key)}>
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {stacks.length > 0 && (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
          {stacks.map(shown).map(withCount).map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
              <div className="min-w-0 flex-1 basis-44">
                <div className="font-medium">
                  {s.setCode.toUpperCase()} #{s.collectorNumber}
                  <span className="font-normal text-muted"> · {s.setName}</span>
                </div>
                <div className="text-[13px] text-muted">
                  {[
                    s.condition,
                    FINISH[s.finish] ?? s.finish,
                    s.lang !== "en" && s.lang.toUpperCase(),
                    s.proxy && "proxy",
                    s.altered && "altered",
                    s.signed && "signed",
                    s.misprint && "misprint",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  {" · "}
                  {s.location ? s.location : <span className="text-warn">needs a home</span>}
                  {!prices.hide && ` · ${money(s.unitPrice, prices)} each`}
                  {!prices.hide && s.purchasePrice != null && ` · paid ${money(s.purchasePrice, prices)}`}
                </div>
                {(s.tags?.length ?? 0) > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {s.tags!.map((t) => (
                      <span key={t} className="rounded-md bg-(--panel-2) px-1.5 py-0.5 text-xs font-medium">
                        {tagLabel(t)}
                      </span>
                    ))}
                  </div>
                )}
                {s.printingConfidence === "guessed" && (
                  <div className="mt-1 text-[13px] text-warn">
                    Printing guessed{s.matchNote ? `: ${s.matchNote}` : " from the name"}. Its value uses the cheapest printing.{" "}
                    <button type="button" className="-my-3 inline-flex min-h-11 items-center font-medium underline" disabled={busy === s.id} onClick={() => setCorrecting(s)}>
                      Pick the printing
                    </button>
                  </div>
                )}
                {s.printingConfidence !== "guessed" && s.matchNote && <div className="mt-1 text-[13px] text-warn">{s.matchNote}</div>}
                {!s.location && (
                  <button
                    type="button"
                    className="mt-2 inline-flex min-h-11 items-center rounded-xl border border-line px-3 text-sm font-medium hover:bg-(--panel-2) disabled:opacity-40"
                    disabled={busy === s.id}
                    onClick={() => setMoving(s)}
                  >
                    Give {s.quantity === 1 ? "it" : "them"} a home
                  </button>
                )}
              </div>
              <div className="ml-auto flex items-center gap-1">
                <button
                  aria-label={`One fewer of ${s.setCode.toUpperCase()} #${s.collectorNumber}`}
                  className="h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40"
                  disabled={busy === s.id || s.quantity <= 1}
                  onClick={() => step(s, -1)}
                >
                  −
                </button>
                <span className="w-8 text-center font-semibold tabular-nums" aria-label={`${s.quantity} copies`}>
                  {s.quantity}
                </span>
                <button
                  aria-label={`One more of ${s.setCode.toUpperCase()} #${s.collectorNumber}`}
                  className="h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40"
                  disabled={busy === s.id || s.quantity >= 1000}
                  onClick={() => step(s, 1)}
                >
                  +
                </button>
                <button
                  aria-label={`More for ${s.setCode.toUpperCase()} #${s.collectorNumber}`}
                  aria-haspopup="dialog"
                  className="ml-1 grid h-11 w-11 place-items-center rounded-xl text-muted hover:bg-(--panel-2) hover:text-foreground disabled:opacity-40"
                  disabled={busy === s.id}
                  onClick={() => setMenu(s)}
                >
                  <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor">
                    <circle cx="5.5" cy="12" r="1.6" />
                    <circle cx="12" cy="12" r="1.6" />
                    <circle cx="18.5" cy="12" r="1.6" />
                  </svg>
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[13px] text-muted" role="status">
        {saved}
      </p>
      {menu && (
        <>
          <div className="sheet-scrim" onClick={() => setMenu(undefined)} />
          <div className="sheet" role="dialog" aria-modal="true" aria-label={`${menu.setCode.toUpperCase()} #${menu.collectorNumber}`} onKeyDown={(e) => e.key === "Escape" && setMenu(undefined)}>
            <div className="sheet-title">
              {menu.quantity}× {menu.setName} #{menu.collectorNumber}
              {menu.location ? ` · ${menu.location}` : ""}
            </div>
            <button
              type="button"
              className="sheet-link"
              autoFocus
              onClick={() => {
                setMenu(undefined);
                setMoving(menu);
              }}
            >
              {menu.location ? "Move to another box or binder" : "Give it a home"}
            </button>
            <button
              type="button"
              className="sheet-link"
              onClick={() => {
                setMenu(undefined);
                setCorrecting(menu);
              }}
            >
              {menu.printingConfidence === "guessed" ? "Fix the printing, finish or condition" : "Correct the printing, finish or condition"}
            </button>
            {!prices.hide && (
              <button
                type="button"
                className="sheet-link"
                onClick={() => {
                  setMenu(undefined);
                  setPaid(menu.purchasePrice == null ? "" : String(Math.round(convert(menu.purchasePrice, prices) * 100) / 100));
                  setPaying(menu);
                }}
              >
                {menu.purchasePrice == null ? "Add what you paid" : "Change what you paid"}
              </button>
            )}
            <button
              type="button"
              className="sheet-link"
              onClick={() => {
                setMenu(undefined);
                setTagText((menu.tags ?? []).filter((t) => !isListTag(t)).join(", "));
                setTagProblem(undefined);
                setTagging(menu);
              }}
            >
              {(menu.tags?.length ?? 0) > 0 ? "Change tags" : "Add tags"}
            </button>
            <button
              type="button"
              className="sheet-link"
              onClick={() => {
                const has = (menu.tags ?? []).some(isFavouriteTag);
                void saveTags(menu, has ? (menu.tags ?? []).filter((t) => !isFavouriteTag(t)) : [...(menu.tags ?? []), FAVOURITE]);
                setMenu(undefined);
              }}
            >
              {(menu.tags ?? []).some(isFavouriteTag) ? "Take off your favourites" : "Add to favourites"}
            </button>
            <button
              type="button"
              className="sheet-link"
              onClick={() => {
                const has = (menu.tags ?? []).some(isTradeTag);
                void saveTags(menu, has ? (menu.tags ?? []).filter((t) => !isTradeTag(t)) : [...(menu.tags ?? []), "trade"]);
                setMenu(undefined);
              }}
            >
              {(menu.tags ?? []).some(isTradeTag) ? "Take off the for-trade list" : "Put on the for-trade list"}
            </button>
            <button
              type="button"
              className="sheet-link"
              onClick={() => {
                setMenu(undefined);
                setSellCount(1);
                setSellPrice(menu.unitPrice == null || prices.hide ? "" : String(Math.round(convert(menu.unitPrice, prices) * 100) / 100));
                setSellNote("");
                setSelling(menu);
              }}
            >
              {menu.quantity === 1 ? "I sold it" : "I sold some"}
            </button>
            <button type="button" className="sheet-link text-danger" onClick={() => setQty(menu, 0)}>
              Remove {menu.quantity === 1 ? "this copy" : `these ${menu.quantity} copies`} from your collection
            </button>
            <button type="button" className="sheet-close" onClick={() => setMenu(undefined)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {tagging && (
        <>
          <div className="sheet-scrim" onClick={() => setTagging(undefined)} />
          <div className="sheet" role="dialog" aria-modal="true" aria-label="Tags" onKeyDown={(e) => e.key === "Escape" && setTagging(undefined)}>
            <div className="sheet-title">Tags</div>
            <form
              className="space-y-3 px-3 pb-2"
              onSubmit={(e) => {
                e.preventDefault();
                // "For trade" and "favourite" have their own lines in the menu: they stay as they are.
                const lists = (tagging.tags ?? []).filter(isListTag);
                const typed = [...new Set(tagText.split(",").map((t) => t.trim()).filter(Boolean))];
                const long = typed.find((t) => t.length > TAG_MAX_LENGTH);
                if (long) return setTagProblem(`A tag can be up to ${TAG_MAX_LENGTH} letters long. Shorten “${long.length > 24 ? `${long.slice(0, 24)}…` : long}”.`);
                if (typed.length + lists.length > TAGS_PER_STACK) return setTagProblem(`Copies can have up to ${TAGS_PER_STACK} tags.`);
                void saveTags(tagging, [...typed, ...lists]);
              }}
            >
              <p className="text-sm text-muted">Your own labels for these copies, like &ldquo;cube&rdquo; or &ldquo;lent to Sam&rdquo;. Separate them with commas. Search finds them with tag:cube.</p>
              <input
                autoFocus
                className="h-12 w-full rounded-md border border-line bg-panel px-3 text-base md:h-11 md:text-sm"
                value={tagText}
                onChange={(e) => {
                  setTagText(e.target.value);
                  setTagProblem(undefined);
                }}
                maxLength={TAGS_PER_STACK * (TAG_MAX_LENGTH + 2)}
                placeholder="cube, lent to Sam"
                aria-label="Tags, separated by commas"
                aria-invalid={tagProblem ? true : undefined}
              />
              {tagProblem && (
                <p className="text-sm text-danger" role="alert">
                  {tagProblem}
                </p>
              )}
              <button type="submit" className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50" disabled={busy === tagging.id}>
                {busy === tagging.id ? "Saving…" : "Save"}
              </button>
            </form>
            <button type="button" className="sheet-close" onClick={() => setTagging(undefined)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {selling && (
        <>
          <div className="sheet-scrim" onClick={() => setSelling(undefined)} />
          <div className="sheet" role="dialog" aria-modal="true" aria-label="Sold" onKeyDown={(e) => e.key === "Escape" && setSelling(undefined)}>
            <div className="sheet-title">
              Sold: {selling.setName} #{selling.collectorNumber}
            </div>
            <form
              className="space-y-3 px-3 pb-2"
              onSubmit={(e) => {
                e.preventDefault();
                void sell(selling);
              }}
            >
              <p className="text-sm text-muted">They leave your collection, and the sale goes in the activity log, where your sales add up.</p>
              {selling.quantity > 1 && (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">Copies</span>
                  <button type="button" className="h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40" disabled={sellCount <= 1} onClick={() => setSellCount((n) => n - 1)} aria-label="One fewer">
                    −
                  </button>
                  <span className="w-8 text-center font-semibold tabular-nums">{sellCount}</span>
                  <button type="button" className="h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40" disabled={sellCount >= selling.quantity} onClick={() => setSellCount((n) => n + 1)} aria-label="One more">
                    +
                  </button>
                </div>
              )}
              {!prices.hide && (
                <label className="flex items-center gap-2">
                  <span className="text-sm font-medium">{currencySymbol(prices)}</span>
                  <input
                    inputMode="decimal"
                    className="h-12 w-32 rounded-md border border-line bg-panel px-3 text-base md:h-11 md:text-sm"
                    value={sellPrice}
                    onChange={(e) => setSellPrice(e.target.value)}
                    placeholder="0.00"
                    aria-label="Price each copy sold for"
                  />
                  <span className="text-sm text-muted">each</span>
                </label>
              )}
              <input
                className="h-12 w-full rounded-md border border-line bg-panel px-3 text-base md:h-11 md:text-sm"
                value={sellNote}
                onChange={(e) => setSellNote(e.target.value)}
                maxLength={200}
                placeholder="Who to, or where (optional)"
                aria-label="Note"
              />
              <button type="submit" className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50" disabled={busy === selling.id}>
                {busy === selling.id ? "Saving…" : `Record the sale`}
              </button>
            </form>
            <button type="button" className="sheet-close" onClick={() => setSelling(undefined)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {paying && (
        <>
          <div className="sheet-scrim" onClick={() => setPaying(undefined)} />
          <div className="sheet" role="dialog" aria-modal="true" aria-label="What you paid" onKeyDown={(e) => e.key === "Escape" && setPaying(undefined)}>
            <div className="sheet-title">What you paid</div>
            <form
              className="space-y-3 px-3 pb-2"
              onSubmit={(e) => {
                e.preventDefault();
                void savePaid(paying);
              }}
            >
              <p className="text-sm text-muted">
                For each copy of {paying.setName} #{paying.collectorNumber}. The Value page sets it against what they&rsquo;re worth now. Leave it empty to forget it.
              </p>
              <label className="flex items-center gap-2">
                <span className="text-sm font-medium">{currencySymbol(prices)}</span>
                <input
                  autoFocus
                  inputMode="decimal"
                  className="h-12 w-32 rounded-md border border-line bg-panel px-3 text-base md:h-11 md:text-sm"
                  value={paid}
                  onChange={(e) => setPaid(e.target.value)}
                  placeholder="0.00"
                  aria-label="Price paid for each copy"
                />
                <span className="text-sm text-muted">each</span>
              </label>
              <button
                type="submit"
                className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50"
                disabled={busy === paying.id}
              >
                {busy === paying.id ? "Saving…" : "Save"}
              </button>
            </form>
            <button type="button" className="sheet-close" onClick={() => setPaying(undefined)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {correcting && <CorrectSheet name={name} copies={correcting} onSave={(change, count) => correct(correcting, change, count)} onClose={() => setCorrecting(undefined)} />}
      {moving && (
        <MoveSheet
          title={moving.location ? "Move to another box or binder" : `Give ${moving.quantity === 1 ? "it" : "them"} a home`}
          sub={`${moving.quantity}× ${moving.setName} #${moving.collectorNumber}, ${moving.location ? `now in ${moving.location}` : "with no box or binder yet"}.`}
          places={places}
          current={moving.location}
          max={moving.quantity}
          onPick={(to, count) => move(moving, to, count)}
          onClose={() => setMoving(undefined)}
        />
      )}
    </div>
  );
}
