"use client";

import { useEffect, useState } from "react";
import { Sheet } from "@/components/deck/Sheet";
import { Segmented } from "@/components/scanner/Segmented";
import { LANGUAGES } from "@/components/scanner/types";
import { CONDITIONS } from "@/components/add/form";

/** What can be corrected about copies (PATCH /api/collection/items/:id { change }). */
export type CopyChange = { printingId?: string; finish?: "nonfoil" | "foil" | "etched"; condition?: string; lang?: string; proxy?: boolean };

type Copies = {
  printingId: string;
  quantity: number;
  finish: string;
  condition: string;
  lang: string;
  proxy: boolean;
  setCode: string;
  collectorNumber: string;
  location: string;
  printingConfidence: string;
};
type Printing = { id: string; setCode: string; setName: string; collectorNumber: string; finishes: string[]; releasedAt: string | null };

const FINISH_LABEL: Record<string, string> = { nonfoil: "Non-foil", foil: "Foil", etched: "Etched" };
const ORDER = Object.keys(FINISH_LABEL);

/**
 * Say what copies really are: the printing, finish, condition, language, or that they're proxies.
 * Everything else about them stays (place, tags, what you paid). With several copies it asks how
 * many (all by default). The sheet saves nothing itself: `onSave` does.
 */
export function CorrectSheet({
  name,
  copies,
  onSave,
  onClose,
}: {
  name: string;
  copies: Copies;
  onSave: (change: CopyChange, count: number) => Promise<void>;
  onClose: () => void;
}) {
  const [printings, setPrintings] = useState<Printing[] | "loading" | "failed">("loading");
  const [printingId, setPrintingId] = useState(copies.printingId);
  const [finish, setFinish] = useState(copies.finish);
  const [condition, setCondition] = useState(copies.condition);
  const [lang, setLang] = useState(copies.lang);
  const [proxy, setProxy] = useState(copies.proxy);
  const [count, setCount] = useState(copies.quantity);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/cards/lookup?name=${encodeURIComponent(name)}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ printings: Printing[] }>) : Promise.reject(new Error(String(r.status)))))
      .then((d) => live && setPrintings(d.printings))
      .catch(() => live && setPrintings("failed"));
    return () => {
      live = false;
    };
  }, [name]);

  const list = Array.isArray(printings) ? printings : [];
  const printing = list.find((p) => p.id === printingId);
  // The finishes this printing comes in, and the copies' own even if the card data doesn't list it.
  const finishes = [...new Set([...(printing?.finishes ?? [copies.finish]), ...(printingId === copies.printingId ? [copies.finish] : [])])]
    .filter((f) => f in FINISH_LABEL)
    .sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  useEffect(() => {
    if (finishes.length && !finishes.includes(finish)) setFinish(finishes[0]);
  }, [finishes, finish]);

  const guessed = copies.printingConfidence === "guessed";
  const change: CopyChange = {
    // A guessed printing is confirmed by saving it as it is.
    ...(printingId !== copies.printingId || guessed ? { printingId } : {}),
    ...(finish !== copies.finish ? { finish: finish as CopyChange["finish"] } : {}),
    ...(condition !== copies.condition ? { condition } : {}),
    ...(lang !== copies.lang ? { lang } : {}),
    ...(proxy !== copies.proxy ? { proxy } : {}),
  };
  const nothing = Object.keys(change).length === 0;
  const field = "h-12 w-full rounded-lg border border-line bg-background px-3 text-base text-foreground md:h-11 md:text-sm";
  const label = "block text-sm font-medium text-muted";
  const conditions = CONDITIONS.includes(copies.condition) || !copies.condition ? CONDITIONS : [copies.condition, ...CONDITIONS];
  const langs = LANGUAGES.some((l) => l.code === copies.lang) ? LANGUAGES : [{ code: copies.lang, label: copies.lang.toUpperCase() }, ...LANGUAGES];

  async function save() {
    if (busy || nothing) return;
    setBusy(true);
    await onSave(change, count);
    setBusy(false);
  }

  return (
    <Sheet
      title="Correct these copies"
      sub={`${copies.quantity}× ${copies.setCode.toUpperCase()} #${copies.collectorNumber}${copies.location ? ` · ${copies.location}` : ""}. Where they are, tags and what you paid stay as they are.`}
      onClose={onClose}
    >
      <form
        className="space-y-4 px-3 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {copies.quantity > 1 && (
          <div className="flex min-h-12 items-center justify-between gap-3">
            <span id="correct-count" className="text-[15px]">
              How many
            </span>
            <span className="flex items-center gap-1" role="group" aria-labelledby="correct-count">
              <button type="button" aria-label="One fewer" className="h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40" disabled={busy || count <= 1} onClick={() => setCount((n) => n - 1)}>
                −
              </button>
              <span className="w-14 text-center font-semibold tabular-nums" aria-live="polite">
                {count === copies.quantity ? `All ${count}` : count}
              </span>
              <button type="button" aria-label="One more" className="h-11 w-11 rounded-xl border border-line text-lg disabled:opacity-40" disabled={busy || count >= copies.quantity} onClick={() => setCount((n) => n + 1)}>
                +
              </button>
            </span>
          </div>
        )}
        <label className="block space-y-1">
          <span className={label}>Printing{list.length > 1 ? ` (${list.length})` : ""}</span>
          <select className={field} value={printingId} onChange={(e) => setPrintingId(e.target.value)} disabled={!list.length}>
            {!list.some((p) => p.id === copies.printingId) && (
              <option value={copies.printingId}>
                {copies.setCode.toUpperCase()} #{copies.collectorNumber}
              </option>
            )}
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.setCode.toUpperCase()} #{p.collectorNumber} · {p.setName}
                {p.releasedAt ? ` (${p.releasedAt.slice(0, 4)})` : ""}
              </option>
            ))}
          </select>
          {printings === "loading" && <span className="block text-[13px] text-muted">Loading the printings…</span>}
          {printings === "failed" && <span className="block text-[13px] text-muted">The other printings need a connection.</span>}
          {guessed && printingId === copies.printingId && <span className="block text-[13px] text-warn">This printing was guessed. Pick the right one, or save to say it&rsquo;s right.</span>}
        </label>
        {finishes.length > 1 ? (
          <div className="space-y-1">
            <span id="correct-finish" className={label}>
              Finish
            </span>
            <Segmented name="correct-finish" labelledBy="correct-finish" value={finish} options={finishes.map((f) => ({ value: f, label: FINISH_LABEL[f] }))} onChange={setFinish} />
          </div>
        ) : (
          <p className="text-sm">
            <span className="text-muted">Finish: </span>
            {FINISH_LABEL[finishes[0] ?? finish]} only
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className={label}>Condition</span>
            <select className={field} value={condition} onChange={(e) => setCondition(e.target.value)}>
              {!copies.condition && <option value="">Not given</option>}
              {conditions.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className={label}>Language</span>
            <select className={field} value={lang} onChange={(e) => setLang(e.target.value)}>
              {langs.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="flex min-h-11 items-center gap-3 text-base md:text-sm">
          <input type="checkbox" checked={proxy} onChange={(e) => setProxy(e.target.checked)} className="h-5 w-5 accent-(--accent)" />
          {count === 1 ? "It's a proxy" : "They're proxies"}
        </label>
        <button type="submit" className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50" disabled={busy || nothing}>
          {busy ? "Saving…" : guessed && Object.keys(change).length === 1 && change.printingId === copies.printingId ? "That's the right printing" : "Save"}
        </button>
      </form>
    </Sheet>
  );
}
