"use client";

import { useId, useState } from "react";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";
import { sameBox } from "./text";

/** Not a place name: names are trimmed, so none starts with a space. */
const NEW = " new";

/**
 * Where scanned cards live: the boxes and binders you already have (so "binder 2" never quietly
 * becomes a second "Binder 2"), no place, or a new one typed in. A plain select like "Scan into"
 * above it, so a long list of boxes scrolls the phone's own picker.
 */
export function PlacePicker({ label, value, places, onChange, noneLabel = "No place yet" }: { label: string; value: string; places: readonly string[]; onChange: (location: string) => void; noneLabel?: string }) {
  const ids = useId();
  const [adding, setAdding] = useState(false);
  const [fresh, setFresh] = useState("");
  const current = value.trim();
  const options = current && !places.includes(current) ? [current, ...places] : places;

  function use() {
    const to = sameBox(fresh, places);
    if (!to) return;
    onChange(to);
    setAdding(false);
    setFresh("");
  }

  return (
    <div className="space-y-1">
      <label htmlFor={`${ids}-place`} className="block text-sm font-medium text-muted">
        {label}
      </label>
      <select
        id={`${ids}-place`}
        className="h-12 w-full min-w-0 rounded-lg border border-line bg-background px-3 text-base text-foreground"
        value={adding ? NEW : current}
        onChange={(e) => {
          if (e.target.value === NEW) setAdding(true);
          else {
            setAdding(false);
            onChange(e.target.value);
          }
        }}
      >
        <option value="">{noneLabel}</option>
        {options.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
        <option value={NEW}>A new box or binder…</option>
      </select>
      {adding && (
        <form
          className="flex gap-2 pt-1"
          onSubmit={(e) => {
            e.preventDefault();
            use();
          }}
        >
          <label className="sr-only" htmlFor={`${ids}-new`}>
            Name of the new box or binder
          </label>
          <input
            id={`${ids}-new`}
            autoFocus
            value={fresh}
            onChange={(e) => setFresh(e.target.value)}
            maxLength={PLACE_MAX_LENGTH}
            autoComplete="off"
            enterKeyHint="done"
            placeholder="Name it, e.g. Binder 3"
            className="h-12 min-w-0 flex-1 rounded-lg border border-line bg-background px-3 text-base text-foreground placeholder:text-muted"
          />
          <button type="submit" disabled={!fresh.trim()} className="min-h-12 shrink-0 rounded-lg border border-line px-4 font-medium disabled:opacity-40">
            Use
          </button>
        </form>
      )}
    </div>
  );
}
