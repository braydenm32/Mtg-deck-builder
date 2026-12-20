import type { CardEntry } from "@/lib/cards/identity";
import type { addRequestSchema } from "./schemas";
import { PLACE_MAX_LENGTH } from "./limits";
import type { z } from "zod";

/**
 * Putting a removed stack back (the card page's Undo). No server code here: the card page builds
 * the request with it, and POST /api/collection/items reads it back with `addEntries`.
 */

type AddRequest = z.input<typeof addRequestSchema>;
type AddCard = z.output<typeof addRequestSchema>["cards"][number];

/** What a stack carries, as the card page has it. */
export type StackFields = {
  printingId: string;
  quantity: number;
  finish: string;
  lang: string;
  condition: string;
  location: string;
  altered: boolean;
  signed: boolean;
  misprint: boolean;
  proxy: boolean;
  purchasePrice: number | null;
  source: string;
  printingConfidence: string;
  matchNote: string;
  tags?: string[] | null;
};

/**
 * The add request that brings a removed stack back as it was: every field but its id and the date
 * it was first added. `decks` are the decks that lost a copy when it was removed; they take one again.
 */
export function readdRequest(s: StackFields, decks: number[] = []): AddRequest {
  return {
    source: s.source,
    cards: [
      {
        scryfallId: s.printingId,
        quantity: s.quantity,
        finish: s.finish as "nonfoil" | "foil" | "etched",
        lang: s.lang,
        condition: s.condition || undefined,
        location: s.location.slice(0, PLACE_MAX_LENGTH) || undefined,
        altered: s.altered,
        signed: s.signed,
        misprint: s.misprint,
        proxy: s.proxy,
        purchasePrice: s.purchasePrice ?? undefined,
        printingConfidence: s.printingConfidence === "guessed" ? "guessed" : "exact",
        matchNote: s.matchNote,
        tags: s.tags?.length ? s.tags : undefined,
      },
    ],
    reclaim: decks.length ? decks : undefined,
    restore: true,
  };
}

/** The cards of a checked add request as entries for addCards. */
export function addEntries(cards: AddCard[]): CardEntry[] {
  return cards.map((c) => {
    const identity =
      "scryfallId" in c && typeof c.scryfallId === "string" && !("identity" in c)
        ? { scryfallId: c.scryfallId, lang: (c as { lang?: string }).lang }
        : (c as { identity: CardEntry["identity"] }).identity;
    return {
      identity,
      quantity: c.quantity,
      finish: c.finish,
      condition: c.condition,
      location: c.location,
      altered: c.altered,
      signed: c.signed,
      misprint: c.misprint,
      proxy: c.proxy,
      purchasePrice: c.purchasePrice,
      printingConfidence: c.printingConfidence,
      matchNote: c.matchNote,
      tags: c.tags,
    };
  });
}
