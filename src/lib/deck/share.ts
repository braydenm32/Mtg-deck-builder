import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, decks } from "@/db/schema";
import { cachedDeckCombos } from "@/lib/spellbook/client";
import { BRACKETS, estimateBracket, type Bracket } from "./bracket";
import { KNOWN_TWO_CARD_COMBOS } from "./combos";
import { deckEntries } from "./entries";
import { getDeck, targetBracketOf } from "./store";
import { frontType } from "./text";

/**
 * A deck's read-only link (/s/<token>): anyone with the link sees the commander and the list, and
 * nothing else of yours (no notes, prices, locations, buy or proxy marks, or other decks). Turning
 * it off forgets the token, so the old link stops working; turning it on again makes a new one.
 */

const TYPE_ORDER = ["Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment", "Land"];

/** 22 characters of randomness: unguessable, and short enough to paste in a group chat. */
export const newShareToken = () => randomBytes(16).toString("base64url");

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

/** Share the deck (keeping its link if it has one) or stop sharing it. Returns the token, or null. */
export async function setDeckShared(db: Db, deckId: number, on: boolean): Promise<string | null | undefined> {
  const [deck] = await db.select({ token: decks.shareToken }).from(decks).where(eq(decks.id, deckId));
  if (!deck) return undefined;
  if (!on) {
    await db.update(decks).set({ shareToken: null }).where(eq(decks.id, deckId));
    return null;
  }
  if (deck.token) return deck.token;
  const token = newShareToken();
  await db.update(decks).set({ shareToken: token }).where(eq(decks.id, deckId));
  return token;
}

export type SharedCard = { name: string; quantity: number; manaCost: string | null; imageNormal: string | null };
export type SharedDeck = {
  name: string;
  colorIdentity: string;
  bracket: number;
  /** The bracket its cards put it in (the Overview's estimate), honest Rule 0 information. */
  estimate: number;
  commanders: { name: string; typeLine: string; imageNormal: string | null }[];
  /** The 99 by card type, each sorted by mana value then name. */
  groups: { type: string; count: number; cards: SharedCard[] }[];
  count: number;
};

/** The shared deck for a link, or undefined when the link is wrong or was turned off. */
export async function sharedDeck(db: Db, token: string): Promise<SharedDeck | undefined> {
  if (!TOKEN.test(token)) return undefined;
  const [row] = await db.select({ id: decks.id }).from(decks).where(eq(decks.shareToken, token));
  if (!row) return undefined;
  const [v, combos] = await Promise.all([getDeck(db, row.id), cachedDeckCombos(db, row.id)]);
  if (!v) return undefined;
  const main = v.cards.filter((c) => c.board === "main");
  const byType = new Map<string, typeof main>();
  for (const c of main) {
    const t = frontType(c);
    const type = TYPE_ORDER.find((x) => t.includes(x)) ?? "Other";
    byType.set(type, [...(byType.get(type) ?? []), c]);
  }
  const groups = [...byType.entries()]
    .sort(([a], [b]) => (TYPE_ORDER.indexOf(a) + 1 || 99) - (TYPE_ORDER.indexOf(b) + 1 || 99))
    .map(([type, list]) => ({
      type,
      count: list.reduce((n, c) => n + c.quantity, 0),
      cards: list
        .sort((a, b) => a.cmc - b.cmc || a.name.localeCompare(b.name))
        .map((c) => ({ name: c.name, quantity: c.quantity, manaCost: c.manaCost, imageNormal: c.imageNormal })),
    }));
  return {
    name: v.deck.name,
    colorIdentity: v.deck.colorIdentity,
    bracket: targetBracketOf(v.deck.settings),
    // Its combos from the deck's last Commander Spellbook answer (cache only) and the built-in list.
    estimate: estimateBracket(deckEntries(v), { combos: [...KNOWN_TWO_CARD_COMBOS, ...combos] }).bracket,
    commanders: v.commanders.map((c) => ({ name: c.name, typeLine: c.typeLine, imageNormal: c.imageNormal })),
    groups,
    count: v.commanders.length + main.reduce((n, c) => n + c.quantity, 0),
  };
}

/** The list as plain text ("1 Sol Ring"), commander first, for pasting into another app. */
export function sharedDecklist(d: SharedDeck): string {
  return [...d.commanders.map((c) => `1 ${c.name}`), "", ...d.groups.flatMap((g) => g.cards.map((c) => `${c.quantity} ${c.name}`))].join("\n");
}

/**
 * What the link's preview (its Open Graph image and description, src/app/s/[token]) shows: the deck's
 * name, its commanders and their picture, colours and bracket. All of it is on the shared page too,
 * and a link that's been turned off has none. Two small reads, not the whole deck.
 */
export type SharedPreview = { name: string; colorIdentity: string; bracket: number; commanders: { name: string; imageNormal: string | null }[] };

export async function sharedPreview(db: Db, token: string): Promise<SharedPreview | undefined> {
  if (!TOKEN.test(token)) return undefined;
  const [d] = await db
    .select({ name: decks.name, colorIdentity: decks.colorIdentity, settings: decks.settings, commander: decks.commanderOracleId, partner: decks.partnerOracleId })
    .from(decks)
    .where(eq(decks.shareToken, token));
  if (!d) return undefined;
  const ids = [d.commander, d.partner].filter((x): x is string => !!x);
  const rows = ids.length ? await db.select({ oracleId: cards.oracleId, name: cards.name, imageNormal: cards.imageNormal }).from(cards).where(inArray(cards.oracleId, ids)) : [];
  return {
    name: d.name,
    colorIdentity: d.colorIdentity,
    bracket: targetBracketOf(d.settings),
    commanders: ids.flatMap((id) => rows.filter((r) => r.oracleId === id).map((r) => ({ name: r.name, imageNormal: r.imageNormal }))),
  };
}

/** "Korvold, Fae-Cursed King · Bracket 3 (Upgraded)": the link preview's line under the deck's name. */
export function previewLine(p: Pick<SharedPreview, "commanders" | "bracket">): string {
  const b = BRACKETS[p.bracket as Bracket];
  return [p.commanders.map((c) => c.name).join(" + ") || "Commander deck", b ? `Bracket ${p.bracket} (${b.name})` : ""].filter(Boolean).join(" · ");
}
