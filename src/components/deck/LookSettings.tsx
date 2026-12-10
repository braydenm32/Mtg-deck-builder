"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { artistLook, artistOf, LOOKS } from "@/lib/aesthetic/looks";
import { DEFAULT_STRENGTH, STRENGTHS, tagLabel, type Aesthetic } from "@/lib/aesthetic/settings";
import { ArtTagSearch } from "./ArtTagSearch";
import { VibePicker } from "./Vibes";
import { showDeckToast } from "./DeckRowActions";

/*
 * Choosing a deck's look: printing looks as chips (with how many of your copies have each), artists
 * you own, what the art shows (Scryfall art tags), and how strictly to stick to them (Prefer -> Only,
 * a three-stop slider). Saving keeps the deck as it is apart from which of your copies it holds;
 * Rebuild picks its cards again.
 */

const chip = (on: boolean) =>
  `inline-flex min-h-11 items-center gap-1.5 rounded-full border px-4 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
    on ? "border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] font-medium" : "border-line hover:bg-background"
  }`;

/** The pickers alone (looks, artists, art tags, strictness), for the Look tab and the New deck form. */
export function LookPicker({
  value,
  onChange,
  owned,
  artists,
  idPrefix = "look",
  vibeFirst = false,
}: {
  value: Aesthetic;
  onChange: (a: Aesthetic) => void;
  owned?: { id: string; copies: number }[];
  artists: { name: string; copies: number }[];
  idPrefix?: string;
  /** Lead with the vibe, then what the art shows, then printing looks (Start from a look). */
  vibeFirst?: boolean;
}) {
  const looks = value.looks ?? [];
  const tags = value.tags ?? [];
  const strength = value.strength ?? DEFAULT_STRENGTH;
  const [artist, setArtist] = useState("");
  const chosenArtists = looks.map(artistOf).filter((a): a is string => !!a);
  const toggle = (id: string) => onChange({ ...value, looks: looks.includes(id) ? looks.filter((l) => l !== id) : [...looks, id] });
  const addArtist = () => {
    const name = artists.find((a) => a.name.toLowerCase() === artist.trim().toLowerCase())?.name ?? artist.trim();
    if (name && !chosenArtists.includes(name)) onChange({ ...value, looks: [...looks, artistLook(name)] });
    setArtist("");
  };
  const stop = STRENGTHS.findIndex((s) => s.id === strength);
  const printingLooks = (
    <>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm text-muted">{vibeFirst ? "And printings with any one of these looks" : "Cards need any one of these looks"}</legend>
        <div className="flex flex-wrap gap-2">
          {LOOKS.map((l) => {
            const n = owned?.find((o) => o.id === l.id)?.copies;
            return (
              <label key={l.id} className={chip(looks.includes(l.id))} title={l.help}>
                <input type="checkbox" className="sr-only" checked={looks.includes(l.id)} onChange={() => toggle(l.id)} />
                {l.label}
                {n !== undefined && <span className="text-xs font-normal tabular-nums text-muted">{n.toLocaleString("en-US")}</span>}
              </label>
            );
          })}
          {chosenArtists.map((a) => (
            <button key={a} type="button" className={chip(true)} onClick={() => toggle(artistLook(a))} aria-label={`Remove art by ${a}`}>
              Art by {a}
              <span aria-hidden className="text-muted">
                ×
              </span>
            </button>
          ))}
        </div>
        {owned && <p className="text-xs text-muted">Numbers are copies you own in each look.</p>}
      </fieldset>

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          addArtist();
        }}
      >
        <input
          className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3 text-base"
          value={artist}
          onChange={(e) => setArtist(e.target.value)}
          placeholder="An artist, e.g. Rebecca Guay"
          list={`${idPrefix}-artists`}
          aria-label="Add an artist"
          autoComplete="off"
        />
        <datalist id={`${idPrefix}-artists`}>
          {artists.map((a) => (
            <option key={a.name} value={a.name}>
              {a.copies} {a.copies === 1 ? "copy" : "copies"}
            </option>
          ))}
        </datalist>
        <button type="submit" className="inline-flex min-h-11 items-center rounded-md border border-line bg-panel px-4 text-sm font-medium hover:bg-background disabled:opacity-50" disabled={!artist.trim()}>
          Add artist
        </button>
      </form>
    </>
  );
  const artShows = (
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm text-muted">And what the art shows{tags.length > 1 ? " (any one of these)" : ""}</legend>
        {tags.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {tags.map((t) => (
              <button key={t} type="button" className={chip(true)} onClick={() => onChange({ ...value, tags: tags.filter((x) => x !== t) })} aria-label={`Remove ${tagLabel(t)}`}>
                {tagLabel(t)}
                <span aria-hidden className="text-muted">
                  ×
                </span>
              </button>
            ))}
          </div>
        )}
        <ArtTagSearch chosen={tags} onAdd={(slug) => onChange({ ...value, tags: [...tags, slug] })} idPrefix={idPrefix} />
        <p className="text-xs text-muted">From Scryfall’s art tags: what people have tagged in each picture.</p>
      </fieldset>
  );
  const vibe = (
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm text-muted">{vibeFirst ? "A vibe: how the art should feel" : "And a vibe"}</legend>
        <VibePicker value={value.vibe} onChange={(vibe) => onChange({ ...value, vibe })} idPrefix={idPrefix} />
      </fieldset>
  );
  return (
    <div className="space-y-4">
      {vibeFirst ? (
        <>
          {vibe}
          {artShows}
          {printingLooks}
        </>
      ) : (
        <>
          {printingLooks}
          {artShows}
          {vibe}
        </>
      )}

      <div className="space-y-2">
        <label htmlFor={`${idPrefix}-strength`} className="text-sm text-muted">
          How strict
        </label>
        <input
          id={`${idPrefix}-strength`}
          type="range"
          min={0}
          max={STRENGTHS.length - 1}
          step={1}
          value={stop}
          onChange={(e) => onChange({ ...value, strength: STRENGTHS[Number(e.target.value)].id })}
          className="h-11 w-full accent-[var(--accent)]"
          aria-valuetext={STRENGTHS[stop].label}
          list={`${idPrefix}-stops`}
        />
        <datalist id={`${idPrefix}-stops`}>
          {STRENGTHS.map((s, i) => (
            <option key={s.id} value={i} />
          ))}
        </datalist>
        <div className="grid grid-cols-3 text-xs text-muted" aria-hidden>
          {STRENGTHS.map((s, i) => (
            <span key={s.id} className={`${i === 1 ? "text-center" : i === 2 ? "text-right" : ""} ${i === stop ? "font-semibold text-foreground" : ""}`}>
              {s.label}
            </span>
          ))}
        </div>
        <p className="text-sm text-muted">{STRENGTHS[stop].help}</p>
      </div>
    </div>
  );
}

const sorted = (list?: string[]) => JSON.stringify([...(list ?? [])].sort());
const same = (a: Aesthetic | null, b: Aesthetic) =>
  !!a &&
  (a.strength ?? DEFAULT_STRENGTH) === (b.strength ?? DEFAULT_STRENGTH) &&
  sorted(a.looks) === sorted(b.looks) &&
  sorted(a.tags) === sorted(b.tags) &&
  a.vibe?.id === b.vibe?.id;

/** The Look tab's settings: the pickers, Save, Rebuild with this look, and Take the look off. */
export function LookSettings({
  deckId,
  current,
  owned,
  artists,
  hasCards,
}: {
  deckId: number;
  current: Aesthetic | null;
  owned: { id: string; copies: number }[];
  artists: { name: string; copies: number }[];
  hasCards: boolean;
}) {
  const router = useRouter();
  const [value, setValue] = useState<Aesthetic>(current ?? { looks: [], tags: [], strength: DEFAULT_STRENGTH });
  const [busy, setBusy] = useState<"save" | "rebuild" | "off">();
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();
  const dirty = !same(current, value);
  const empty = !(value.looks ?? []).length && !(value.tags ?? []).length && !value.vibe;

  async function send(url: string, body: unknown, method = "PATCH") {
    const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
    if (!res?.ok) {
      setError("That didn’t work. Your choices are still here. Try again.");
      return undefined;
    }
    return res.json().catch(() => ({}));
  }

  const aesthetic = (): Aesthetic => ({ looks: value.looks ?? [], tags: value.tags ?? [], ...(value.vibe ? { vibe: value.vibe } : {}), strength: value.strength ?? DEFAULT_STRENGTH });

  async function save() {
    setBusy("save");
    setError(undefined);
    setNote(undefined);
    if (await send(`/api/decks/${deckId}`, { settings: { aesthetic: aesthetic() } })) {
      showDeckToast({ message: hasCards ? "Look saved. Rebuild to pick cards for it." : "Look saved." });
      router.refresh();
    }
    setBusy(undefined);
  }

  async function rebuild() {
    setBusy("rebuild");
    setError(undefined);
    setNote(undefined);
    if (dirty && !(await send(`/api/decks/${deckId}`, { settings: { aesthetic: aesthetic() } }))) return setBusy(undefined);
    const r = await send(`/api/decks/${deckId}/rebuild`, {}, "POST");
    if (r) {
      setNote(r.warnings?.length ? r.warnings.join(" ") : "Rebuilt around the look. Locked and hand-added cards were kept.");
      router.refresh();
    }
    setBusy(undefined);
  }

  async function off() {
    setBusy("off");
    setError(undefined);
    if (await send(`/api/decks/${deckId}`, { settings: { aesthetic: null } })) {
      setValue({ looks: [], tags: [], strength: DEFAULT_STRENGTH });
      showDeckToast({ message: "Look taken off. Rebuild to pick cards without it." });
      router.refresh();
    }
    setBusy(undefined);
  }

  const picker = <LookPicker value={value} onChange={setValue} owned={owned} artists={artists} />;
  return (
    <div className="space-y-4">
      {current ? (
        // A deck with a look leads with how it's doing; the pickers wait behind "Change the look".
        <details className="group rounded-xl border border-line" open={dirty || undefined}>
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm font-medium">
            Change the look or how strict
            <span className="text-muted transition-transform group-open:rotate-90" aria-hidden>
              ›
            </span>
          </summary>
          <div className="border-t border-line p-3">{picker}</div>
        </details>
      ) : (
        picker
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="inline-flex min-h-11 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-fg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          onClick={rebuild}
          disabled={!!busy || empty}
        >
          {busy === "rebuild" ? "Rebuilding…" : "Rebuild with this look"}
        </button>
        {dirty && (
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-md border border-line bg-panel px-4 text-sm font-medium hover:bg-background disabled:opacity-50"
            onClick={save}
            disabled={!!busy || empty}
          >
            {busy === "save" ? "Saving…" : "Save without rebuilding"}
          </button>
        )}
        {current && (
          <button type="button" className="inline-flex min-h-11 items-center rounded-md px-3 text-sm text-muted hover:text-foreground disabled:opacity-50" onClick={off} disabled={!!busy}>
            {busy === "off" ? "Taking it off…" : "Take the look off"}
          </button>
        )}
      </div>
      {empty && <p className="text-sm text-muted">Pick a look, an artist, something in the art or a vibe to build around.</p>}
      {note && (
        <p className="text-sm text-muted" role="status">
          {note}
        </p>
      )}
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
