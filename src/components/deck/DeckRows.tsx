import Image from "next/image";
import Link from "next/link";
import type { DeckRow } from "@/app/decks/[id]/data";
import type { PriceView } from "@/lib/money";
import { cardRoles } from "@/lib/deck/roles";
import { comboKey } from "@/lib/deck/bracket";
import { withoutReplace, type UpgradePair } from "@/lib/deck/upgrade-pairs";
import { PendingRow } from "../offline/PendingRow";
import { Badge, ManaCost, money } from "../ui";
import { DeckAddButtons, DeckRowActions, type RowPicture } from "./DeckRowActions";

/**
 * A slot's state as one quiet word (R8 in docs/design/3-numbers-audit.md). Only the states you can act
 * on get a coloured chip; a placed card just says where it lives.
 */
export function SlotChip({ c }: { c: DeckRow }) {
  switch (c.state) {
    case "placed":
      if (c.basic) return <span>Basic land</span>;
      // Where it lives keeps its room; the reason after it gives way first on a narrow phone.
      return <span className="max-w-[70%] shrink-0 truncate">{[c.placedProxy ? "Proxy" : null, c.location || "Owned"].filter(Boolean).join(" · ")}</span>;
    case "free":
      return (
        <>
          <Badge tone="accent">Free copy</Badge>
          <FreeAt c={c} />
        </>
      );
    case "shared":
      return (
        <>
          <Badge tone="warn">Shared</Badge>
          <FreeAt c={c} />
        </>
      );
    case "other-deck":
      return (
        <Badge tone="warn" className="min-w-0 max-w-full">
          <span className="truncate">In {c.inDecks.map((d) => d.name).join(", ") || "another deck"}</span>
        </Badge>
      );
    case "not-owned":
      return <Badge>{c.acquire === "proxy" ? "Proxy" : "Buy"}</Badge>;
    default:
      return <Badge>No card data</Badge>;
  }
}

/** On the maybeboard, which box or binder the free copies are in, so you can pull the card to try it. */
function FreeAt({ c }: { c: DeckRow }) {
  if (c.board !== "maybe" || !c.freeAt?.length) return null;
  // Kept whole ahead of "Added by …", which gives way first on a narrow phone.
  return <span className="max-w-[70%] shrink-0 truncate">{c.freeAt.map((p) => p.location || "Needs a home").join(", ")}</span>;
}

/** A short mark beside a row's state, by card (a reprint due on Missing): the badge's text and its tooltip. */
export type RowNote = { text: string; title?: string };

/**
 * Deck cards as calm, tappable rows: name and mana cost, then the slot state and why it's here.
 * `prices` shows each card's cheapest price; `thumbs` adds a small card image (the Upgrades tab);
 * `art` adds the card's own picture (the exact printing the deck shows) on the left, which opens large;
 * `chip={false}` leaves out the state when the section heading already says it; `columns` lays long
 * lists out in two columns on a wide laptop. `pairs` (Upgrades) names the deck card each suggestion
 * would replace, with a one-tap Swap; `combos` (Upgrades, a deck aimed at Bracket 3 or lower) marks a
 * suggestion that would finish a two-card combo with a card in the deck (comboFinishers in bracket.ts);
 * `notes` adds a badge to a card's row, by oracle id.
 */
export function DeckRows({
  deckId,
  rows,
  prices,
  thumbs = false,
  art = false,
  chip = true,
  columns = false,
  pairs,
  combos,
  notes,
}: {
  deckId: number;
  rows: DeckRow[];
  prices?: PriceView;
  thumbs?: boolean;
  art?: boolean;
  chip?: boolean;
  columns?: boolean;
  pairs?: ReadonlyMap<number, UpgradePair>;
  combos?: ReadonlyMap<string, string>;
  notes?: ReadonlyMap<string, RowNote>;
}) {
  const deckTags = [...new Set(rows.flatMap((r) => r.tags ?? []))].sort((a, b) => a.localeCompare(b));
  return (
    // Two columns once the list itself is wide enough (it was "from 1100px of screen": the same width
    // with the sidebar), so it stays in one beside the laptop's card pane until there's room for two.
    <div className={columns ? "@container" : undefined}>
    <ul
      className={`grid gap-px overflow-hidden rounded-xl border border-line bg-line ${columns ? "@min-[788px]:grid-cols-2 @min-[788px]:[&>li:last-child:nth-child(odd)]:col-span-2" : ""}`}
    >
      {rows.map((c) => {
        const price = prices && c.priceUsd != null ? money(c.priceUsd, prices) : null;
        const suggestion = c.board === "upgrade" || c.board === "wanted";
        const pair = suggestion ? pairs?.get(c.id) : undefined;
        const comboWith = suggestion ? combos?.get(comboKey(c.name)) : undefined;
        const note = notes?.get(c.oracleId);
        // An older rebuild wrote "Would replace …" into a suggestion's reason; the pair says it now.
        const reason = suggestion ? withoutReplace(c.reason ?? "") : c.reason;
        const why = reason && !c.basic && reason !== "Basic land" ? reason : null;
        // A deck row opens its sheet when tapped; a suggestion links to the card page when you own it.
        const sheet = !c.basic && !suggestion;
        const link = suggestion && c.owned > 0;
        const text = (
          <>
            {(thumbs || (art && !sheet)) && (
              <span className="relative aspect-[488/680] w-10 shrink-0 overflow-hidden rounded-[5%] bg-skeleton">
                {c.imageSmall && <Image src={c.imageSmall} alt="" fill sizes="40px" className="object-cover" />}
              </span>
            )}
            <span className={`block min-w-0 flex-1 py-1 ${link ? "relative" : ""}`}>
              <span className="flex min-w-0 items-center gap-2">
                <span className={`min-w-0 text-[15px] font-medium ${thumbs ? "line-clamp-2" : "truncate"}`}>
                  {c.quantity > 1 && <span className="font-normal text-muted">{c.quantity}× </span>}
                  {link ? (
                    // The link covers the row's text, so the whole area is the tap target.
                    <Link className="after:absolute after:-inset-y-2 after:inset-x-0 hover:underline" href={`/collection/${c.oracleId}`}>
                      {c.name}
                    </Link>
                  ) : (
                    c.name
                  )}
                </span>
                {c.gameChanger && <Badge tone="warn">Game Changer</Badge>}
              </span>
              {(chip || price || note || (why && !thumbs) || (c.tags ?? []).length > 0) && (
                <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted">
                  {chip && <SlotChip c={c} />}
                  {note && (
                    <Badge title={note.title} className="shrink-0">
                      {note.text}
                    </Badge>
                  )}
                  {(c.tags ?? []).map((t) => (
                    <Badge key={t} tone="accent" className="shrink-0">
                      {t}
                    </Badge>
                  ))}
                  {price && <span className="shrink-0 tabular-nums">{price}</span>}
                  {why && !thumbs && (
                    <span className="min-w-0 truncate">
                      {chip || price ? "· " : ""}
                      {why}
                    </span>
                  )}
                </span>
              )}
              {comboWith && (
                <span className="mt-1 flex min-w-0">
                  <Badge tone="warn" className="min-w-0 max-w-full">
                    <span className="truncate">Bracket 4 combo with {comboWith}</span>
                  </Badge>
                </span>
              )}
              {/* On Upgrades the reason gets its own line, and the card it would replace the next. */}
              {why && thumbs && <span className={`mt-0.5 text-xs text-muted ${pair ? "line-clamp-1" : "line-clamp-2"}`}>{why}</span>}
              {pair && (
                <span className="mt-0.5 line-clamp-2 text-xs text-muted">
                  Would replace <span className="text-foreground">{pair.out.name}</span> · {pair.why}
                </span>
              )}
            </span>
            {/* With a thumbnail the cost is on the card, so a phone leaves it out to give the name room. */}
            <span className={`shrink-0 ${thumbs ? "hidden min-[600px]:inline" : ""}`}>
              <ManaCost cost={c.manaCost} />
            </span>
          </>
        );
        // Hidden while an edit on this device hasn't reached the page yet (removed, moved, added).
        return (
          <PendingRow key={c.id} deckId={deckId} row={{ id: c.id, oracleId: c.oracleId, board: c.board }}>
            {/* With Swap, Add and Maybe a phone puts the buttons on a line of their own, so the card's name and what it replaces keep their room. */}
            <li className={`flex min-h-14 min-w-0 items-center gap-3 bg-panel py-1 pr-1 ${sheet ? "" : "pl-3"} ${pair ? "flex-wrap gap-y-0 min-[600px]:flex-nowrap" : ""}`}>
              {sheet ? (
                <DeckRowActions
                  deckId={deckId}
                  row={{
                    id: c.id,
                    oracleId: c.oracleId,
                    name: c.name,
                    locked: c.locked,
                    board: c.board,
                    acquire: c.acquire,
                    state: c.state,
                    owned: c.owned,
                    roles: cardRoles(c),
                    customRoles: c.roleOverride != null,
                    tags: c.tags ?? [],
                    deckTags,
                    printingId: (c as { printingId?: string | null }).printingId ?? null,
                    // Rows drawn on the device include cards added there (src/lib/offline/deck-model.ts).
                    pendingKey: (c as { pendingKey?: string }).pendingKey,
                  }}
                  picture={art ? rowPicture(c) : undefined}
                >
                  {text}
                </DeckRowActions>
              ) : (
                <>
                  {text}
                  {suggestion ? (
                    <DeckAddButtons deckId={deckId} oracleId={c.oracleId} name={c.name} swapFor={pair?.out} className={pair ? "-mt-1 basis-full justify-end min-[600px]:mt-0 min-[600px]:basis-auto" : undefined} />
                  ) : (
                    <span className="w-1" />
                  )}
                </>
              )}
            </li>
          </PendingRow>
        );
      })}
    </ul>
    </div>
  );
}

/** A row's picture for the large view: the exact printing, and the copy it is when the deck holds one. */
function rowPicture(c: DeckRow): RowPicture {
  // A copy of the deck saved on the device by an older version has no pictureFrom.
  return {
    small: c.imageSmall,
    normal: c.imageNormal,
    from: c.pictureFrom,
    printing: c.picturePrinting ?? null,
    location: c.location,
    finish: c.placedFinish,
    proxy: c.placedProxy,
    twoFaced: (c.cardFaces ?? []).filter((f) => f.imageNormal).length > 1,
  };
}

/** A titled group of rows: "Creatures 24", with an optional line of help and an action. */
export function RowGroup({ title, count, help, aside, children }: { title: string; count?: number; help?: React.ReactNode; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-3">
        <h2 className="text-[15px] font-semibold">
          {title} {count !== undefined && <span className="font-normal tabular-nums text-muted">{count}</span>}
        </h2>
        {aside}
      </div>
      {help && <p className="text-sm text-muted">{help}</p>}
      {children}
    </section>
  );
}
