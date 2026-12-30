import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { artCrop } from "@/components/deck/slots";
import { ownedFrom, pivot, seeded, shuffled } from "@/lib/pick";

/*
 * "Name the card": one of your own cards a day, shown as its art alone, with four of your cards'
 * names to choose from. The day picks the card (the same on every device, a new one at midnight);
 * rounds after the first are for playing on and don't count. The other three names are your cards
 * of the same kind where there are some, so a creature isn't given away by three lands.
 */

export type ArtGuess = {
  /** The day it's for (YYYY-MM-DD) and the round within it (0 is the day's own card). */
  day: string;
  round: number;
  /** The art alone, and the whole card to show once it's named. */
  art: string;
  image: string;
  oracleId: string;
  name: string;
  /** Four names, the right one among them, in the order to show. */
  choices: string[];
};

/** Your cards looked up for one round: the card to name, then enough others to find three of its kind. */
const LOOKED_UP = 12;
const CHOICES = 4;

type Row = { oracle_id: string; name: string; type_line: string; image: string | null };

const COLUMNS = sql`ci.oracle_id, c.name, c.type_line, COALESCE(p.image_normal, c.image_normal) AS image`;
// A picture from Scryfall (so there's an art crop), and not a basic land: those are every set's and say nothing.
const PICTURED = sql`COALESCE(p.image_normal, c.image_normal) LIKE 'https://cards.scryfall.io/%' AND c.type_line NOT LIKE 'Basic %'`;

const KINDS = ["Creature", "Land", "Planeswalker", "Instant", "Sorcery", "Artifact", "Enchantment", "Battle"];
/** The kind a card is, for choosing names that could plausibly be it. Pure. */
export const kindOf = (typeLine: string) => KINDS.find((k) => typeLine.split(" — ")[0].includes(k)) ?? "";

/**
 * The four names for a round: the answer and three others, of the answer's kind first. Undefined
 * when there aren't three other names to offer. Pure.
 */
export function choicesFor(answer: { name: string; type_line: string }, others: readonly { name: string; type_line: string }[], rand: () => number): string[] | undefined {
  const names = new Map<string, string>();
  for (const o of others) if (o.name !== answer.name && !names.has(o.name)) names.set(o.name, kindOf(o.type_line));
  const kind = kindOf(answer.type_line);
  const ranked = [...names].sort((a, b) => Number(b[1] === kind) - Number(a[1] === kind)).map(([name]) => name);
  if (ranked.length < CHOICES - 1) return undefined;
  return shuffled([answer.name, ...ranked.slice(0, CHOICES - 1)], rand);
}

/** The round's card and names, or null when the collection is too small to play (fewer than four pictured cards). */
export async function artGuess(db: Db, day: string, round = 0): Promise<ArtGuess | null> {
  const rand = seeded(`name-the-card|${day}|${round}`);
  const rows = await ownedFrom<Row>(
    db,
    Array.from({ length: LOOKED_UP }, () => pivot(rand)),
    COLUMNS,
    PICTURED,
  );
  const [answer, ...others] = rows;
  if (!answer?.image) return null;
  const choices = choicesFor(answer, others, rand);
  const art = artCrop(answer.image);
  if (!choices || !art) return null;
  return { day, round, art, image: answer.image, oracleId: answer.oracle_id, name: answer.name, choices };
}
