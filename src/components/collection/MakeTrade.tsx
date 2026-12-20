"use client";

import { useEffect, useMemo, useState } from "react";
import { Sheet } from "@/components/deck/Sheet";
import { showDeckToast } from "@/components/shell/Toast";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";
import { planGive, type TradeLine, type TradeStack } from "@/lib/collection/trade";
import { sendOrQueue } from "@/lib/offline/collection-outbox";

const FINISH: Record<string, string> = { foil: " · foil", etched: " · etched" };
const copies = (n: number) => (n === 1 ? "1 copy" : `${n} copies`);

/**
 * Make the trade the calculator adds up: the copies you give leave the collection (from the stacks
 * shown, for-trade copies and ones no deck uses first; pick another where you have several), and the
 * cards you get come in, where you say. One write, and one Undo in the note that follows.
 */
export function MakeTrade({ give, get, places, onDone, onClose }: { give: TradeLine[]; get: TradeLine[]; places: string[]; onDone: () => void; onClose: () => void }) {
  const [stacks, setStacks] = useState<TradeStack[] | "loading" | "failed">(give.length ? "loading" : []);
  const [first, setFirst] = useState<Record<string, number>>({});
  const [location, setLocation] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    if (!give.length) return;
    let live = true;
    fetch(`/api/collection/trade?cards=${encodeURIComponent(give.map((l) => l.oracleId).join(","))}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ stacks: TradeStack[] }>) : Promise.reject(new Error(String(r.status)))))
      .then((d) => live && setStacks(d.stacks))
      .catch(() => live && setStacks("failed"));
    return () => {
      live = false;
    };
    // The lines are fixed while the sheet is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const list = useMemo(() => (Array.isArray(stacks) ? stacks : []), [stacks]);
  const plan = useMemo(() => planGive(list, give, first), [list, give, first]);
  const ready = Array.isArray(stacks) && plan.short.length === 0;
  const out = give.reduce((n, l) => n + l.quantity, 0);
  const into = get.reduce((n, l) => n + l.quantity, 0);
  const where = (s: TradeStack) => `${s.location || "No box"} · ${s.setCode.toUpperCase()} #${s.collectorNumber}${FINISH[s.finish] ?? ""}`;

  async function make() {
    if (!ready || busy) return;
    setBusy(true);
    setProblem(undefined);
    const r = await sendOrQueue({
      label: `Trade: ${copies(out)} out, ${copies(into)} in`,
      url: "/api/collection/trade",
      method: "POST",
      body: { give: plan.give, get: get.map((l) => ({ oracleId: l.oracleId, quantity: l.quantity })), location: location.trim(), note: note.trim() || undefined },
    });
    setBusy(false);
    if (!r.queued && !r.ok) return setProblem((r.answer as { error?: string } | undefined)?.error ?? "Couldn't make the trade. Try again.");
    onDone();
    showDeckToast(
      r.queued
        ? { message: "Saved on this device. The trade goes through when you're back online." }
        : {
            message: `Traded ${copies(out)} for ${copies(into)}. It's in the activity log.`,
            undo: async () => {
              const u = await sendOrQueue({ label: "Undo the trade", url: "/api/collection/trade/undo", method: "POST" });
              return u.queued || u.ok;
            },
          },
    );
  }

  const field = "h-12 w-full rounded-lg border border-line bg-background px-3 text-base text-foreground md:h-11 md:text-sm";
  return (
    <Sheet title="Make this trade" sub="The copies you give leave your collection and the cards you get come in. You can undo it." onClose={onClose}>
      <form
        className="space-y-4 px-3 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          void make();
        }}
      >
        {give.length > 0 && (
          <section className="space-y-1" aria-labelledby="mt-give">
            <h3 id="mt-give" className="text-sm font-medium text-muted">
              You give
            </h3>
            {stacks === "loading" && <p className="text-sm text-muted">Finding your copies…</p>}
            {stacks === "failed" && <p className="text-sm text-danger">Couldn&rsquo;t find your copies. Making a trade needs a connection.</p>}
            {Array.isArray(stacks) && (
              <ul className="divide-y divide-line">
                {give.map((l) => {
                  const mine = list.filter((s) => s.oracleId === l.oracleId);
                  const taken = plan.give.filter((g) => mine.some((s) => s.id === g.itemId));
                  const owned = mine.reduce((n, s) => n + s.quantity, 0);
                  return (
                    <li key={l.oracleId} className="space-y-1 py-2">
                      <div className="text-sm font-medium">
                        {l.quantity > 1 && <span className="font-normal text-muted">{l.quantity}× </span>}
                        {l.name}
                      </div>
                      {plan.short.includes(l.oracleId) ? (
                        <p className="text-[13px] text-warn">{owned ? `You have only ${copies(owned)}.` : "You don't have this card."}</p>
                      ) : mine.length > 1 ? (
                        <select
                          className={field}
                          aria-label={`Which copies of ${l.name}`}
                          value={first[l.oracleId] ?? taken[0]?.itemId}
                          onChange={(e) => setFirst((f) => ({ ...f, [l.oracleId]: Number(e.target.value) }))}
                        >
                          {mine.map((s) => (
                            <option key={s.id} value={s.id}>
                              {where(s)} ({s.quantity}
                              {s.free < s.quantity ? `, ${s.free} free` : ""})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <p className="text-[13px] text-muted">
                          From {where(mine[0])}
                          {mine[0].free < l.quantity && ` · a deck is using ${mine[0].quantity - mine[0].free === 1 ? "one" : "some"}, so it'll show as missing there`}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
        {get.length > 0 && (
          <section className="space-y-2" aria-labelledby="mt-get">
            <h3 id="mt-get" className="text-sm font-medium text-muted">
              You get
            </h3>
            <p className="text-sm">{get.map((l) => `${l.quantity > 1 ? `${l.quantity}× ` : ""}${l.name}`).join(", ")}</p>
            <label className="block space-y-1">
              <span className="block text-sm font-medium text-muted">Where they go</span>
              <input className={field} list="mt-places" value={location} maxLength={PLACE_MAX_LENGTH} onChange={(e) => setLocation(e.target.value)} placeholder="A box or binder, or leave empty" />
              <datalist id="mt-places">
                {places.map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
            </label>
            <p className="text-[13px] text-muted">Each comes in as its usual printing. If yours is another, fix it on the card&rsquo;s page.</p>
          </section>
        )}
        <input className={field} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Who with (optional)" aria-label="Who with" />
        {problem && (
          <p className="text-sm text-danger" role="alert">
            {problem}
          </p>
        )}
        <button type="submit" className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50" disabled={!ready || busy}>
          {busy ? "Saving…" : "Make the trade"}
        </button>
      </form>
    </Sheet>
  );
}
