"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/shell/icons";
import { fmt } from "@/components/decks/bits";

type Hit = { slug: string; label: string; pictures: number };

/**
 * Search Scryfall's art tags (what card pictures show: vampire, moon, skull, cute) and pick one.
 * Suggestions come from the server as you type; Enter or a tap adds the highlighted one.
 */
export function ArtTagSearch({ chosen, onAdd, idPrefix }: { chosen: readonly string[]; onAdd: (slug: string) => void; idPrefix: string }) {
  const [text, setText] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [loaded, setLoaded] = useState(true);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const listId = `${idPrefix}-${useId()}`;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const needle = text.trim();
  useEffect(() => {
    if (!needle) {
      setHits([]);
      return;
    }
    const ctrl = new AbortController();
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      fetch(`/api/aesthetic/tags?q=${encodeURIComponent(needle)}`, { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : { loaded: true, tags: [] }))
        .then((b: { loaded: boolean; tags: Hit[] }) => {
          setLoaded(b.loaded);
          setHits(b.tags);
          setActive(0);
        })
        .catch(() => {});
    }, 180);
    return () => {
      clearTimeout(timer.current);
      ctrl.abort();
    };
  }, [needle]);

  const options = open ? hits.filter((h) => !chosen.includes(h.slug)).slice(0, 8) : [];
  const pick = (h: Hit) => {
    onAdd(h.slug);
    setText("");
    setHits([]);
    setOpen(false);
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-0 grid w-11 place-items-center text-muted">
          <Icon name="search" />
        </span>
        <label htmlFor={`${listId}-q`} className="sr-only">
          What the art shows
        </label>
        <input
          id={`${listId}-q`}
          type="search"
          role="combobox"
          aria-expanded={options.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={options.length ? `${listId}-${active}` : undefined}
          enterKeyHint="done"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="What the art shows, like vampire or moon"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
          }}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && options.length) {
              e.preventDefault();
              setActive((a) => (a + 1) % options.length);
            } else if (e.key === "ArrowUp" && options.length) {
              e.preventDefault();
              setActive((a) => (a - 1 + options.length) % options.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const h = options[active] ?? options[0];
              if (h) pick(h);
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              setOpen(false);
            }
          }}
          className="h-11 w-full rounded-md border border-line bg-panel pl-11 pr-3 text-base text-foreground placeholder:text-muted"
        />
      </div>
      {options.length > 0 && (
        // Taps on the list don't take focus from the field, so the keyboard stays up.
        <ul id={listId} role="listbox" aria-label="Art tags" className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel" onPointerDown={(e) => e.preventDefault()}>
          {options.map((o, i) => (
            <li
              key={o.slug}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={`flex min-h-12 cursor-pointer items-center gap-3 px-3 text-sm ${i === active ? "bg-background" : ""} hover:bg-background`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o)}
            >
              <span className="min-w-0 flex-1 truncate font-medium">{o.label}</span>
              <span className="shrink-0 text-xs text-muted tabular-nums">
                {fmt(o.pictures)} {o.pictures === 1 ? "picture" : "pictures"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {open && needle && !loaded && <p className="text-sm text-muted">Art tags arrive with the next card download, usually within a day.</p>}
      {open && needle && loaded && !hits.length && <p className="text-sm text-muted">No art tag matches that. Try one word, like “moon”.</p>}
    </div>
  );
}
