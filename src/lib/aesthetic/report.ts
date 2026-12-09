import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { deckCards, printings } from "@/db/schema";
import { cardDataState } from "@/lib/cards/refresh";
import { CLAIMING, ownership, placements, type BuildSettings, type DeckView } from "@/lib/deck/store";
import { copyLooksOf, ownedLooks } from "./data";
import { LOOKS, lookLabel } from "./looks";
import { FITS, hasAesthetic, lookFit, strengthOf, type Aesthetic, type Strength } from "./settings";

/*
 * The deck's Look tab: how many of its cards are in its look, and for the rest what would put them
 * in it (a copy you own in the look, or a printing to get). Reads the deck's cards, your copies of
 * them and their printings: about a hundred cards, never the whole card tables.
 */

/** in: the deck's copy is in the look. swap: you own one in the look, but the deck uses another. get: a printing in the look exists. out: none does. */
export type LookStatus = "in" | "swap" | "get" | "out";

export type LookCard = {
  oracleId: string;
  name: string;
  status: LookStatus;
  /** The picture to show: the copy in the look, the printing to get, or the card's usual one. */
  image: string | null;
  /** "Your ZNR #285, foil" / "In Edgar Markov's deck" / "SLD #123". */
  detail: string;
  /** Looks the shown copy or printing has that the deck asks for ("Full art"). */
  matched: string[];
  /** For "get": the cheapest printing in the look (US$), when Scryfall has a price. */
  priceUsd: number | null;
};

export type LookReport = {
  aesthetic: Aesthetic | null;
  strength: Strength;
  /** The deck's cards (commanders and the 99, basic lands left out) by status, "in" first. */
  cards: LookCard[];
  counts: Record<LookStatus, number>;
  basics: number;
  /** Copies you own per look, for the picker. */
  owned: { id: string; label: string; copies: number }[];
  artists: { name: string; copies: number }[];
  /** The card data predates printing looks: they arrive with the next download. */
  outdated: boolean;
};

const ORDER: LookStatus[] = ["in", "swap", "get", "out"];
const printingName = (p: { setCode: string; collectorNumber: string }) => `${p.setCode.toUpperCase()} #${p.collectorNumber}`;

export async function lookReport(db: Db, v: DeckView): Promise<LookReport> {
  const settings = (v.deck.settings ?? {}) as BuildSettings;
  const aesthetic = hasAesthetic(settings.aesthetic) ? settings.aesthetic : null;
  const [state, mine] = await Promise.all([cardDataState(db), ownedLooks(db)]);
  const owned = LOOKS.map((l) => ({ id: l.id as string, label: l.label, copies: mine.looks.get(l.id) ?? 0 }));
  const artists = mine.artists;
  const base = { aesthetic, strength: strengthOf(aesthetic), owned, artists, outdated: !!state.outdated };
  const counts: Record<LookStatus, number> = { in: 0, swap: 0, get: 0, out: 0 };

  const rows = [...v.commanderSlots, ...v.cards.filter((c) => c.board === "main")];
  const basics = rows.filter((r) => r.basic).reduce((n, r) => n + r.quantity, 0);
  const spells = rows.filter((r) => !r.basic);
  if (!aesthetic || !spells.length) return { ...base, cards: [], counts, basics };

  const ids = [...new Set(spells.map((r) => r.oracleId))];
  const [dcRows, own, elsewhere, prints] = await Promise.all([
    db
      .select({ id: deckCards.id, itemId: deckCards.collectionItemId })
      .from(deckCards)
      .where(and(eq(deckCards.deckId, v.deck.id), inArray(deckCards.board, ["main", "commander"]))),
    ownership(db, ids),
    placements(db, { excludeDeckId: v.deck.id }),
    db
      .select({
        id: printings.id,
        oracleId: printings.oracleId,
        setCode: printings.setCode,
        collectorNumber: printings.collectorNumber,
        lang: printings.lang,
        looks: printings.looks,
        imageNormal: printings.imageNormal,
        priceUsd: printings.priceUsd,
        priceUsdFoil: printings.priceUsdFoil,
        priceUsdEtched: printings.priceUsdEtched,
      })
      .from(printings)
      .where(inArray(printings.oracleId, ids)),
  ]);
  const placedItem = new Map(dcRows.map((r) => [r.id, r.itemId]));
  const stacks = [...own.values()].flatMap((o) => o.stacks);
  const stackLooks = await copyLooksOf(db, stacks);
  const byPrinting = new Map(prints.map((p) => [p.id, p]));
  const wanted = (looks: readonly string[]) => (aesthetic.looks ?? []).filter((l) => looks.includes(l)).map(lookLabel);

  const out: LookCard[] = [];
  for (const r of spells) {
    const cardStacks = own.get(r.oracleId)?.stacks ?? [];
    const fitOf = (id: number) => lookFit(aesthetic, stackLooks.get(id) ?? []);
    const free = (id: number, quantity: number) => quantity - (elsewhere.byStack.get(id) ?? 0) > 0;
    const placedId = placedItem.get(r.id) ?? null;
    const placed = cardStacks.find((s) => s.id === placedId);
    // An idea holds no copies: it would use your best free copy.
    const using = placed ?? (!CLAIMING.includes(v.deck.status) ? [...cardStacks].filter((s) => free(s.id, s.quantity)).sort((a, b) => fitOf(b.id) - fitOf(a.id))[0] : undefined);
    const print = (s: { printingId: string }) => byPrinting.get(s.printingId);
    const copyName = (s: (typeof cardStacks)[number]) => {
      const p = print(s);
      return [p ? printingName(p) : "", s.finish !== "nonfoil" ? s.finish : "", s.location].filter(Boolean).join(", ");
    };
    let card: LookCard;
    if (using && fitOf(using.id) >= FITS) {
      card = { oracleId: r.oracleId, name: r.name, status: "in", image: print(using)?.imageNormal ?? r.imageNormal, detail: `Your ${copyName(using)}`, matched: wanted(stackLooks.get(using.id) ?? []), priceUsd: null };
    } else {
      const better = cardStacks.filter((s) => s !== using && fitOf(s.id) >= FITS).sort((a, b) => Number(free(b.id, b.quantity)) - Number(free(a.id, a.quantity)))[0];
      if (better) {
        const held = !free(better.id, better.quantity);
        const decks = elsewhere.byCard.get(r.oracleId)?.decks.map((d) => d.name) ?? [];
        card = {
          oracleId: r.oracleId,
          name: r.name,
          status: "swap",
          image: print(better)?.imageNormal ?? r.imageNormal,
          detail: held && decks.length ? `Your ${copyName(better)} is in ${decks.join(", ")}` : `You own one: ${copyName(better)}`,
          matched: wanted(stackLooks.get(better.id) ?? []),
          priceUsd: null,
        };
      } else {
        const fitting = prints
          .filter((p) => p.oracleId === r.oracleId && lookFit(aesthetic, p.looks ?? []) >= FITS)
          .map((p) => ({ p, price: p.priceUsd ?? p.priceUsdFoil ?? p.priceUsdEtched }))
          .sort((a, b) => Number(b.p.lang === "en") - Number(a.p.lang === "en") || (a.price ?? Infinity) - (b.price ?? Infinity));
        const pick = fitting.find((f) => f.p.id === r.printingId) ?? fitting[0];
        card = pick
          ? {
              oracleId: r.oracleId,
              name: r.name,
              status: "get",
              image: pick.p.imageNormal ?? r.imageNormal,
              detail: fitting.length > 1 ? `${printingName(pick.p)} and ${fitting.length - 1} more` : printingName(pick.p),
              matched: wanted(pick.p.looks ?? []),
              priceUsd: pick.price ?? null,
            }
          : { oracleId: r.oracleId, name: r.name, status: "out", image: r.imageNormal, detail: "Not printed in this look", matched: [], priceUsd: null };
      }
    }
    counts[card.status] += 1;
    out.push(card);
  }
  out.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
  return { ...base, cards: out, counts, basics };
}
