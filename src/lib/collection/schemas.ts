import { z } from "zod";
import { PLACE_MAX_LENGTH, TAG_MAX_LENGTH, TAGS_PER_STACK } from "./limits";

const finish = z.enum(["nonfoil", "foil", "etched"]);

const tags = z.array(z.string().max(TAG_MAX_LENGTH)).max(TAGS_PER_STACK);

const stackFields = {
  quantity: z.number().int().min(1).max(1000).default(1),
  finish: finish.default("nonfoil"),
  condition: z.string().max(40).optional(),
  /** Kept to PLACE_MAX_LENGTH when stored (resolveEntries); longer text from older clients is cut, not refused. */
  location: z.string().max(200).optional(),
  altered: z.boolean().optional(),
  signed: z.boolean().optional(),
  misprint: z.boolean().optional(),
  proxy: z.boolean().optional(),
  purchasePrice: z.number().min(0).optional(),
  /** Pass "guessed" to keep a stack flagged (e.g. undoing a removal). */
  printingConfidence: z.enum(["exact", "guessed"]).optional(),
  /** The stack's match note, kept as it was (undoing a removal). */
  matchNote: z.string().max(300).optional(),
  /** Your own labels; "trade" puts the stack on the for-trade list. */
  tags: tags.optional(),
};

/** A card the caller already identified by Scryfall ID (scanner, manual add). */
export const addPrintingSchema = z.object({
  scryfallId: z.string().uuid(),
  lang: z.string().max(5).optional(),
  ...stackFields,
});

/** A card the server should match (name, set + number, ...). */
export const addEntrySchema = z.object({
  identity: z
    .object({
      scryfallId: z.string().optional(),
      name: z.string().max(200).optional(),
      setCode: z.string().max(10).optional(),
      collectorNumber: z.string().max(20).optional(),
      lang: z.string().max(5).optional(),
      tcgplayerId: z.number().int().optional(),
    })
    .refine((i) => i.scryfallId || i.name || (i.setCode && i.collectorNumber) || i.tcgplayerId, {
      message: "identity needs a scryfallId, name, setCode + collectorNumber, or tcgplayerId",
    }),
  ...stackFields,
});

export const addRequestSchema = z.object({
  source: z.string().max(40).default("manual"),
  cards: z.array(z.union([addPrintingSchema, addEntrySchema])).min(1).max(5000),
  /** Undoing a removal: the decks that lost a copy (from the removal's answer) take one again. */
  reclaim: z.array(z.number().int().positive()).max(50).optional(),
  /** Putting copies back (Undo of a removal): the want list isn't touched. Other adds take what you get off it. */
  restore: z.boolean().optional(),
});

/**
 * The stack's updatedAt as the device last saw it, sent with a change to a copy count, tags or what
 * you paid: the server turns the change down (409) when the stack has changed since. Optional.
 */
const seen = z.string().max(40).optional();

/** { quantity } sets the stack's size (0 removes it); { location, moveQuantity? } moves copies to another box or binder. */
export const updateItemSchema = z.union([
  z.object({ quantity: z.number().int().min(0).max(1000), seen }),
  z.object({ location: z.string().max(PLACE_MAX_LENGTH), moveQuantity: z.number().int().min(1).max(1000).optional() }),
  /** What you paid for each copy, in US dollars; null forgets it. */
  z.object({ purchasePrice: z.number().min(0).max(1_000_000).nullable(), seen }),
  /** Your own labels for the stack; "trade" puts it on the for-trade list. */
  z.object({ tags, seen }),
  /**
   * Correct what the copies are (src/lib/collection/correct.ts): all of them, or `count`. Undo sends
   * the change back with `printingConfidence` "guessed" and the note, to put a guess back as it was.
   */
  z.object({
    change: z
      .object({
        printingId: z.string().uuid().optional(),
        finish: finish.optional(),
        condition: z.string().max(40).optional(),
        lang: z.string().max(5).optional(),
        proxy: z.boolean().optional(),
        printingConfidence: z.enum(["exact", "guessed"]).optional(),
        matchNote: z.string().max(300).optional(),
      })
      .refine((c) => Object.keys(c).length > 0, "Nothing to change"),
    count: z.number().int().min(1).max(1000).optional(),
    seen,
  }),
]);

/** Sell copies of a stack: how many, what each fetched (US dollars), and a note (who bought them). */
export const sellItemSchema = z.object({ count: z.number().int().min(1).max(1000), priceUsd: z.number().min(0).max(1_000_000).nullable(), note: z.string().max(200).default("") });
