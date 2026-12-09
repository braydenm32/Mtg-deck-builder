import { inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, printings } from "@/db/schema";
import { artistOf, copyLooks } from "./looks";
import { aestheticLabel, hasAesthetic, lookFit, strengthOf, type Aesthetic, type Strength } from "./settings";

/*
 * Server side of deck looks: how well your copies and a card's printings fit a deck's look. Reads
 * only your collection's printings (by ID) and the card rows the builder already loads, never the
 * whole printings table.
 */

const chunks = <T,>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** A copy you hold, as far as looks go. */
export type HeldCopy = { id: number; printingId: string; finish: string };

/**
 * The looks of each stack's copies (printing looks with foil/etched as the copy's finish), by stack
 * ID: of the given stacks, or of every stack you own (one query) when left out.
 */
export async function copyLooksOf(db: Db, stacks?: readonly HeldCopy[]): Promise<Map<number, string[]>> {
  if (!stacks) {
    const rows = await db
      .select({ id: collectionItems.id, finish: collectionItems.finish, looks: printings.looks })
      .from(collectionItems)
      .innerJoin(printings, sql`${printings.id} = ${collectionItems.printingId}`);
    return new Map(rows.map((r) => [r.id, copyLooks(r.looks ?? [], r.finish)]));
  }
  const ids = [...new Set(stacks.map((s) => s.printingId))];
  const looks = new Map<string, string[]>();
  for (const part of chunks(ids, 400)) {
    const rows = await db.select({ id: printings.id, looks: printings.looks }).from(printings).where(inArray(printings.id, part));
    for (const r of rows) looks.set(r.id, r.looks ?? []);
  }
  return new Map(stacks.map((s) => [s.id, copyLooks(looks.get(s.printingId) ?? [], s.finish)]));
}

/** Fits for the builder: of a copy you hold (by stack), and of a card's best printing (from cards.looks). */
export type LookFitter = {
  label: string;
  strength: Strength;
  /** 0..1 for one of your stacks; 0 for a stack it wasn't given. */
  stack: (stackId: number) => number;
  /** 0..1 for the best printing of a card. */
  card: (card: { looks?: string[] | null }) => number;
};

/**
 * The fitter for a deck's look over the given stacks (every stack you own when left out), or
 * undefined when the deck has no look.
 */
export async function lookFitter(db: Db, aesthetic: Aesthetic | null | undefined, stacks?: readonly HeldCopy[]): Promise<LookFitter | undefined> {
  if (!hasAesthetic(aesthetic)) return undefined;
  const byStack = await copyLooksOf(db, stacks);
  const fit = new Map([...byStack].map(([id, looks]) => [id, lookFit(aesthetic, looks)]));
  return {
    label: aestheticLabel(aesthetic),
    strength: strengthOf(aesthetic),
    stack: (id) => fit.get(id) ?? 0,
    card: (c) => lookFit(aesthetic, c.looks ?? []),
  };
}

/**
 * Copies you own in each look, and the artists of your printings (most copies first, for picking
 * "Art by …"). One pass over your collection.
 */
export async function ownedLooks(db: Db, artistLimit = 300): Promise<{ looks: Map<string, number>; artists: { name: string; copies: number }[] }> {
  const rows = await db
    .select({ looks: printings.looks, finish: collectionItems.finish, copies: collectionItems.quantity })
    .from(collectionItems)
    .innerJoin(printings, sql`${printings.id} = ${collectionItems.printingId}`);
  const looks = new Map<string, number>();
  const by = new Map<string, number>();
  for (const r of rows) {
    for (const l of copyLooks(r.looks ?? [], r.finish)) {
      const name = artistOf(l);
      if (name) by.set(name, (by.get(name) ?? 0) + r.copies);
      else looks.set(l, (looks.get(l) ?? 0) + r.copies);
    }
  }
  const artists = [...by]
    .map(([name, copies]) => ({ name, copies }))
    .sort((a, b) => b.copies - a.copies || a.name.localeCompare(b.name))
    .slice(0, artistLimit);
  return { looks, artists };
}

/** Artists of the printings you own, most copies first: for picking "Art by …". */
export async function ownedArtists(db: Db, limit = 300): Promise<{ name: string; copies: number }[]> {
  return (await ownedLooks(db, limit)).artists;
}
