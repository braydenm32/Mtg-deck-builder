"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { fmt } from "@/components/decks/bits";
import { VIBE_PRESETS, type VibePreset } from "@/lib/vibes/presets";
import type { VibeArt } from "@/lib/vibes/store";
import { showDeckToast } from "./DeckRowActions";

/*
 * Vibes: any aesthetic in a few words ("gothic", "cozy tavern", "cosmic") that card artworks are
 * scored against, saved to reuse in any deck's look. Ready-made ones can be tapped instead of typed.
 * The picker sits in the Look settings; the Vibes pages (deck area › More) show the artworks most in
 * a vibe, with thumbs up and down to tune it.
 */

type VibeItem = { id: number; name: string; phrase: string; likes: number; dislikes: number };

const chip = (on: boolean) =>
  `inline-flex min-h-11 items-center gap-1.5 rounded-full border px-4 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
    on ? "border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] font-medium" : "border-line hover:bg-background"
  }`;
const button = "inline-flex min-h-11 items-center rounded-md border border-line bg-panel px-4 text-sm font-medium hover:bg-background disabled:opacity-50";

async function makeVibe(phrase: string, name?: string): Promise<VibeItem | undefined> {
  const res = await fetch("/api/vibes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phrase, name }) }).catch(() => undefined);
  if (!res?.ok) return undefined;
  const v = (await res.json()) as { id: number; name: string; phrase: string };
  return { ...v, likes: 0, dislikes: 0 };
}

/** Ideas shown before "More ideas". */
const IDEAS_FIRST = 8;

/** Ready-made aesthetics as chips (the ones not saved yet); tapping one makes it. */
function Ideas({ saved, onPick, busy }: { saved: readonly string[]; onPick: (p: VibePreset) => void; busy?: string }) {
  const [all, setAll] = useState(false);
  const ideas = VIBE_PRESETS.filter((p) => !saved.some((n) => n.toLowerCase() === p.name.toLowerCase()));
  if (!ideas.length) return null;
  const shown = all ? ideas : ideas.slice(0, IDEAS_FIRST);
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted">Ideas: tap one to use it</p>
      <div className="flex flex-wrap gap-2">
        {shown.map((p) => (
          <button key={p.name} type="button" className={chip(false)} onClick={() => onPick(p)} disabled={!!busy} title={p.phrase}>
            {busy === p.name ? "Making…" : p.name}
          </button>
        ))}
        {ideas.length > IDEAS_FIRST && (
          <button type="button" className="inline-flex min-h-11 items-center px-2 text-sm font-medium text-accent" onClick={() => setAll((a) => !a)} aria-expanded={all}>
            {all ? "Fewer ideas" : `More ideas (${ideas.length - IDEAS_FIRST})`}
          </button>
        )}
      </div>
    </div>
  );
}

/** Pick one vibe for the deck's look: a saved one, a ready-made one, or a new one in your own words. */
export function VibePicker({ value, onChange, idPrefix }: { value?: { id: number; name: string }; onChange: (v: { id: number; name: string } | undefined) => void; idPrefix: string }) {
  const [list, setList] = useState<VibeItem[]>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    fetch("/api/vibes")
      .then((r) => (r.ok ? r.json() : { vibes: [] }))
      .then((b: { vibes: VibeItem[] }) => setList(b.vibes))
      .catch(() => setList([]));
  }, []);

  async function make(phrase: string, name?: string) {
    if (!phrase.trim()) return;
    setBusy(name ?? phrase);
    setError(undefined);
    const v = await makeVibe(phrase.trim(), name);
    if (v) {
      setList((l) => [v, ...(l ?? [])]);
      onChange({ id: v.id, name: v.name });
      if (!name) setText("");
    } else setError("That vibe didn’t save. Try again.");
    setBusy(undefined);
  }

  const shown = list ?? [];
  // A vibe the deck has but the list doesn't (still loading) shows as chosen anyway.
  const chips = value && !shown.some((v) => v.id === value.id) ? [{ id: value.id, name: value.name }, ...shown] : shown;
  return (
    <div className="space-y-3">
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Your vibes">
          {chips.map((v) => (
            <label key={v.id} className={chip(value?.id === v.id)}>
              <input type="radio" className="sr-only" name={`${idPrefix}-vibe`} checked={value?.id === v.id} onChange={() => onChange({ id: v.id, name: v.name })} onClick={() => value?.id === v.id && onChange(undefined)} />
              {v.name}
            </label>
          ))}
        </div>
      )}
      {list && <Ideas saved={shown.map((v) => v.name)} onPick={(p) => make(p.phrase, p.name)} busy={busy} />}
      <div className="flex gap-2">
        <input
          className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3 text-base"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              make(text);
            }
          }}
          placeholder="Or your own, like misty forest"
          aria-label="A vibe in your own words"
          maxLength={120}
          autoComplete="off"
        />
        <button type="button" className={button} onClick={() => make(text)} disabled={!!busy || !text.trim()}>
          {busy && busy === text ? "Making…" : "Make vibe"}
        </button>
      </div>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <p className="text-xs text-muted">
        Scored from each card’s artwork, on top of the deck’s theme.{" "}
        {value ? (
          <Link href={`/decks/vibes/${value.id}`} className="font-medium text-accent">
            See and tune “{value.name}”
          </Link>
        ) : (
          <Link href="/decks/vibes" className="font-medium text-accent">
            Your vibes
          </Link>
        )}
      </p>
    </div>
  );
}

/** The Vibes page's form: make a vibe (ready-made or in your own words) and go tune it. */
export function NewVibeForm({ saved }: { saved: string[] }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  async function make(phrase: string, name?: string) {
    if (!phrase.trim()) return;
    setBusy(name ?? phrase);
    setError(undefined);
    const v = await makeVibe(phrase.trim(), name);
    if (v) router.push(`/decks/vibes/${v.id}`);
    else {
      setError("That vibe didn’t save. Try again.");
      setBusy(undefined);
    }
  }
  return (
    <form
      className="space-y-3 rounded-2xl border border-line bg-panel p-4"
      onSubmit={(e) => {
        e.preventDefault();
        make(text);
      }}
    >
      <label htmlFor="new-vibe" className="block font-medium">
        New vibe
      </label>
      <p className="text-sm text-muted">Any aesthetic: how the art should feel or what it shows. Tap an idea, or describe your own in a few words.</p>
      <Ideas saved={saved} onPick={(p) => make(p.phrase, p.name)} busy={busy} />
      <div className="flex gap-2">
        <input
          id="new-vibe"
          className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3 text-base"
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={120}
          autoComplete="off"
          placeholder="misty forest, golden hour"
        />
        <button type="submit" className="inline-flex min-h-11 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-50" disabled={!!busy || !text.trim()}>
          {busy && busy === text ? "Making…" : "Make vibe"}
        </button>
      </div>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Thumbs up (or down, turned over), in the app's line-icon style. */
function Thumb({ down = false }: { down?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={down ? "rotate-180" : ""}>
      <path d="M7 10v10H4.5a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z" />
      <path d="M7 10l3.6-6.3a1.6 1.6 0 0 1 2.9 1.1L12.8 9h5.6a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.2 20H7" />
    </svg>
  );
}

function ArtTile({ a, onVote, busy }: { a: VibeArt; onVote: (a: VibeArt, vote: "like" | "dislike" | "clear") => void; busy: boolean }) {
  const vote = (v: "like" | "dislike") => onVote(a, a.vote === v ? "clear" : v);
  return (
    <li className="min-w-0 overflow-hidden rounded-xl border border-line bg-panel">
      <Link href={`/collection/${a.oracleId}`} className="relative block aspect-[626/457] bg-skeleton">
        {a.image && <Image src={a.image} alt={a.name} fill sizes="(min-width: 1024px) 220px, 50vw" className="object-cover" />}
      </Link>
      <p className="truncate px-2.5 pt-2 text-xs">{a.name}</p>
      <div className="grid grid-cols-2 gap-1 p-1.5">
        <button
          type="button"
          aria-pressed={a.vote === "like"}
          aria-label={`${a.name}: yes, this is the vibe`}
          disabled={busy}
          onClick={() => vote("like")}
          className={`grid min-h-11 place-items-center rounded-lg ${a.vote === "like" ? "bg-[color-mix(in_srgb,var(--accent)_18%,transparent)] text-accent" : "text-muted hover:bg-background"}`}
        >
          <Thumb />
        </button>
        <button
          type="button"
          aria-pressed={a.vote === "dislike"}
          aria-label={`${a.name}: no, not the vibe`}
          disabled={busy}
          onClick={() => vote("dislike")}
          className={`grid min-h-11 place-items-center rounded-lg ${a.vote === "dislike" ? "bg-[color-mix(in_srgb,var(--danger)_16%,transparent)] text-danger" : "text-muted hover:bg-background"}`}
        >
          <Thumb down />
        </button>
      </div>
    </li>
  );
}

const PAGE = 24;

/** One vibe: the artworks most in it (all cards or yours), thumbs to tune it, reword, delete. */
export function VibeTuner({
  vibe,
  initial,
  total: firstTotal,
  hasIndex,
  decks,
}: {
  vibe: { id: number; name: string; phrase: string; likes: number; dislikes: number };
  initial: VibeArt[];
  total: number;
  hasIndex: boolean;
  decks: { id: number; name: string }[];
}) {
  const router = useRouter();
  const [mine, setMine] = useState(false);
  const [art, setArt] = useState(initial);
  const [total, setTotal] = useState(firstTotal);
  const [busy, setBusy] = useState(false);
  const [counts, setCounts] = useState({ likes: vibe.likes, dislikes: vibe.dislikes });
  const [phrase, setPhrase] = useState(vibe.phrase);
  const [error, setError] = useState<string>();

  async function load(opts: { mine: boolean; count: number }) {
    const res = await fetch(`/api/vibes/${vibe.id}/art?mine=${opts.mine ? 1 : 0}&offset=0&limit=${Math.min(60, opts.count)}`).catch(() => undefined);
    if (!res?.ok) return setError("Couldn’t load the art. Try again.");
    const b = (await res.json()) as { art: VibeArt[]; total: number };
    setArt(b.art);
    setTotal(b.total);
  }

  async function more() {
    setBusy(true);
    const res = await fetch(`/api/vibes/${vibe.id}/art?mine=${mine ? 1 : 0}&offset=${art.length}&limit=${PAGE}`).catch(() => undefined);
    if (res?.ok) {
      const b = (await res.json()) as { art: VibeArt[]; total: number };
      setArt((a) => [...a, ...b.art.filter((x) => !a.some((y) => y.illustrationId === x.illustrationId))]);
    }
    setBusy(false);
  }

  async function onVote(a: VibeArt, vote: "like" | "dislike" | "clear") {
    setBusy(true);
    setError(undefined);
    // Show the thumb at once; the ranking catches up after.
    setArt((list) => list.map((x) => (x.illustrationId === a.illustrationId ? { ...x, vote: vote === "clear" ? null : vote } : x)));
    const res = await fetch(`/api/vibes/${vibe.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ [vote]: a.illustrationId }) }).catch(() => undefined);
    if (res?.ok) {
      const b = (await res.json()) as { likes: number; dislikes: number };
      setCounts({ likes: b.likes, dislikes: b.dislikes });
    } else setError("That didn’t save. Try again.");
    setBusy(false);
  }

  async function rerank() {
    setBusy(true);
    await load({ mine, count: Math.max(PAGE, art.length) });
    setBusy(false);
  }

  async function reword() {
    if (!phrase.trim() || phrase.trim() === vibe.phrase) return;
    setBusy(true);
    const res = await fetch(`/api/vibes/${vibe.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phrase: phrase.trim() }) }).catch(() => undefined);
    if (res?.ok) {
      showDeckToast({ message: "Vibe reworded." });
      router.refresh();
      await load({ mine, count: PAGE });
    } else setError("That didn’t save. Try again.");
    setBusy(false);
  }

  async function remove() {
    setBusy(true);
    const res = await fetch(`/api/vibes/${vibe.id}`, { method: "DELETE" }).catch(() => undefined);
    if (res?.ok) router.push("/decks/vibes");
    else {
      setError("That didn’t work. Try again.");
      setBusy(false);
    }
  }

  const voted = counts.likes + counts.dislikes;
  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-2xl border border-line bg-panel p-4" aria-labelledby="vibe-h">
        <h1 id="vibe-h" className="font-[family-name:var(--font-sora)] text-2xl font-bold">
          {vibe.name}
        </h1>
        <p className="text-sm text-muted">
          The card art most in this vibe, best first. Thumbs up the art that fits and thumbs down the art that doesn’t; the vibe learns from both, and Re-rank shows the new order.
          {voted > 0 && ` You’ve rated ${fmt(counts.likes)} yes and ${fmt(counts.dislikes)} no.`}
        </p>
        {decks.length > 0 && (
          <p className="text-sm text-muted">
            Used by{" "}
            {decks.map((d, i) => (
              <span key={d.id}>
                {i > 0 && ", "}
                <Link href={`/decks/${d.id}/look`} className="font-medium text-accent">
                  {d.name}
                </Link>
              </span>
            ))}
            .
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Which art">
          {[
            [false, "All cards"],
            [true, "Cards you own"],
          ].map(([value, label]) => (
            <label key={String(value)} className={chip(mine === value)}>
              <input
                type="radio"
                name="vibe-mine"
                className="sr-only"
                checked={mine === value}
                onChange={async () => {
                  setMine(value as boolean);
                  setBusy(true);
                  await load({ mine: value as boolean, count: PAGE });
                  setBusy(false);
                }}
              />
              {label as string}
            </label>
          ))}
          <button type="button" className={button} onClick={rerank} disabled={busy}>
            Re-rank
          </button>
        </div>
        {error && (
          <p className="text-sm text-danger" role="alert">
            {error}
          </p>
        )}
      </section>

      {!hasIndex ? (
        <p className="rounded-2xl border border-line bg-panel p-4 text-sm text-muted">The artwork index isn’t on this server, so vibes can’t be scored here.</p>
      ) : art.length === 0 ? (
        <p className="rounded-2xl border border-line bg-panel p-4 text-sm text-muted">{mine ? "None of your cards’ art is in the index yet." : "No art to show."}</p>
      ) : (
        <>
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4" aria-busy={busy}>
            {art.map((a) => (
              <ArtTile key={a.illustrationId} a={a} onVote={onVote} busy={busy} />
            ))}
          </ul>
          {art.length < total && (
            <button type="button" className={button} onClick={more} disabled={busy}>
              Show more
            </button>
          )}
        </>
      )}

      <details className="group rounded-2xl border border-line bg-panel">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-4 text-sm font-medium">
          Reword or delete
          <span className="text-muted transition-transform group-open:rotate-90" aria-hidden>
            ›
          </span>
        </summary>
        <div className="space-y-3 border-t border-line p-4">
          <div className="flex gap-2">
            <input
              className="h-11 min-w-0 flex-1 rounded-md border border-line bg-panel px-3 text-base"
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              maxLength={120}
              aria-label="The vibe’s words"
            />
            <button type="button" className={button} onClick={reword} disabled={busy || !phrase.trim() || phrase.trim() === vibe.phrase}>
              Reword
            </button>
          </div>
          <p className="text-xs text-muted">Rewording keeps your thumbs up and down.</p>
          <button type="button" className="inline-flex min-h-11 items-center rounded-md px-0 text-sm text-danger hover:opacity-80 disabled:opacity-50" onClick={remove} disabled={busy}>
            Delete this vibe{decks.length ? " (and take it off those decks)" : ""}
          </button>
        </div>
      </details>
    </div>
  );
}
