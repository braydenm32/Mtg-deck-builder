"use client";

import { useEffect, useId, useState } from "react";
import { cardIndex, refreshCardIndex, searchCardIndex, type IndexCard } from "@/lib/offline/card-index";
import type { OwnedIndex } from "@/lib/offline/deck-model";
import { editsWait, queueDeckEdit, undoDeckEdit } from "@/lib/offline/outbox";
import { ownedIndex, refreshOwned } from "@/lib/offline/owned";
import { hitOwned, orderHits, ownedText } from "./deck/add-hits";
import { showDeckToast } from "./deck/DeckRowActions";

type Hit = { oracleId: string; name: string; typeLine: string };

/**
 * Search cards in the deck's colours and add one (it's locked, so rebuilding keeps it). With the card
 * list on this device (src/lib/offline/card-index.ts) the search answers as you type and works
 * offline; until it's there, the server answers. Each hit says how many copies you own and how many
 * are free (from the device's owned index), and cards you own come first. On a keyboard, Enter adds
 * the top hit and the arrow keys move through them. The add goes through the device's outbox, so it
 * shows at once and waits on the device when offline; the toast's Undo takes it out again, before or
 * after it's sent. `otag:removal` (any of Scryfall's oracle tags) lists cards doing that job in the
 * deck's colours, yours first; that one needs a connection.
 */
export function DeckAddCard({ deckId, identity }: { deckId: number; identity: string }) {
  const listId = useId();
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Hit[]>([]);
  const [active, setActive] = useState(0);
  const [msg, setMsg] = useState<string>();
  const [index, setIndex] = useState<IndexCard[] | null>(null);
  const [owned, setOwned] = useState<OwnedIndex | null>(null);

  // Open the device's card list when you start searching, and fetch it if it isn't here yet; the same
  // for what you own (fetched again at most every 10 minutes).
  function ready() {
    if (!owned) void ownedIndex().then((o) => o && setOwned(o));
    void refreshOwned()
      .then(() => ownedIndex())
      .then((o) => o && setOwned(o));
    if (index) return;
    void cardIndex().then((cards) => (cards ? setIndex(cards) : refreshCardIndex().then(() => cardIndex().then(setIndex))));
  }

  useEffect(() => {
    setActive(0);
    // otag:removal - Scryfall's tags for what a card does, yours first. Needs a connection.
    const tag = /^\s*otag:(\S+)/i.exec(q)?.[1];
    if (tag) {
      const t = setTimeout(async () => {
        const res = await fetch(`/api/cards/otag?tag=${encodeURIComponent(tag)}&identity=${identity || "C"}`).catch(() => undefined);
        if (!res?.ok) return setMsg(res ? "That search didn’t work. Try again." : "Searching by tag needs a connection.");
        const body = (await res.json()) as { tag: { label: string } | null; cards: Hit[] };
        setFound(body.cards);
        setMsg(!body.tag ? `No tag called “${tag}”. Try otag:removal, otag:ramp or otag:draw.` : body.cards.length ? undefined : `No cards tagged ${body.tag.label} fit this deck’s colours.`);
      }, 250);
      return () => clearTimeout(t);
    }
    if (q.trim().length < 2) return setFound([]);
    if (index) return setFound(searchCardIndex(index, q, { identity: identity.toUpperCase().replace(/[^WUBRG]/g, "") }));
    const t = setTimeout(async () => {
      const res = await fetch(`/api/cards/search?q=${encodeURIComponent(q)}&identity=${identity || "C"}`).catch(() => undefined);
      if (res?.ok) setFound((await res.json()).cards);
      else if (!res) setMsg("Searching needs a connection until this device has the card list. Add cards from the Upgrades tab for now.");
    }, 150);
    return () => clearTimeout(t);
  }, [q, identity, index]);

  const own = (oracleId: string) => hitOwned(owned?.cards.get(oracleId), deckId);
  // A tag search comes back in its own order (yours first, then the most played).
  const hits = /^\s*otag:/i.test(q) ? found : orderHits(found, q, own);

  function add(h: Hit) {
    const key = queueDeckEdit({ kind: "add", deckId, oracleId: h.oracleId, name: h.name, board: "main" });
    const message = editsWait() ? `Added ${h.name}. Saved on this device until it can be sent.` : `Added ${h.name}`;
    // Until it's sent, Undo just drops it; once sent, it takes the card out again.
    showDeckToast({ message, undo: async () => undoDeckEdit(key), local: true });
    setQ("");
    setFound([]);
  }

  return (
    <div className="relative">
      <input
        className="h-11 w-full rounded-md border border-line bg-panel px-3"
        placeholder="Add a card to this deck…"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setMsg(undefined);
        }}
        aria-label="Add a card"
        role="combobox"
        aria-expanded={hits.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={hits.length ? `${listId}-${active}` : undefined}
        autoComplete="off"
        enterKeyHint="done"
        onFocus={ready}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && hits.length) {
            e.preventDefault();
            setActive((a) => (a + 1) % hits.length);
          } else if (e.key === "ArrowUp" && hits.length) {
            e.preventDefault();
            setActive((a) => (a - 1 + hits.length) % hits.length);
          } else if (e.key === "Enter" && hits.length) {
            e.preventDefault();
            add(hits[active] ?? hits[0]);
          } else if (e.key === "Escape" && q) {
            e.preventDefault();
            setQ("");
          }
        }}
      />
      {hits.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Cards to add" className="absolute inset-x-0 top-12 z-10 max-h-72 overflow-auto rounded-md border border-line bg-panel shadow-lg">
          {hits.map((h, i) => {
            const o = own(h.oracleId);
            return (
              <li
                key={h.oracleId}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`flex min-h-11 cursor-pointer items-center gap-3 px-3 py-1 hover:bg-background ${i === active ? "bg-background" : ""}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => add(h)}
              >
                <span className="flex min-w-0 flex-1 flex-col items-start">
                  <span className="text-sm">{h.name}</span>
                  <span className="text-xs text-muted">{h.typeLine}</span>
                </span>
                {o && <span className={`shrink-0 text-xs tabular-nums ${o.free ? "text-accent" : "text-muted"}`}>{ownedText(o)}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {msg && <p className="mt-1 text-xs text-muted" role="status">{msg}</p>}
    </div>
  );
}
