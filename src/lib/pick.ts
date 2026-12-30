import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db/client";

/*
 * Picking a few of your cards at random without reading the whole collection. A card's id is a
 * random-looking string, so "the first card you own at or after this made-up id" lands somewhere
 * new for each made-up id, and costs a row or two instead of every row (Turso bills rows read).
 * The made-up ids come from a seed, so the same seed lands on the same cards: today's date gives
 * the card of the day; Math.random gives a different one each tap.
 */

/** A number from 0 up to 1 for each call, the same run for the same seed (xmur3 into mulberry32). */
export function seeded(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = (Math.imul(h ^ (h >>> 16), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A made-up card id (the shape Scryfall's have), from a run of numbers 0 up to 1. */
export function pivot(rand: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The list in a new order, by the same kind of run. Pure. */
export function shuffled<T>(list: readonly T[], rand: () => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * For each made-up id, the first card you own at or after it that passes `where` (going round to
 * your first such card past the end). One statement; each part walks the collection's index from
 * its id until a card passes, so `where` should pass often. `columns` and `where` name the tables
 * as ci (your copies), c (the card) and p (the printing you own). A part that finds nothing (no
 * card passes at all) is left out.
 */
export async function ownedFrom<Row extends Record<string, unknown>>(db: Db, pivots: readonly string[], columns: SQL, where: SQL): Promise<Row[]> {
  if (!pivots.length) return [];
  // CROSS JOIN keeps your copies as the table walked (in id order), with the card looked up for each.
  const from = sql`FROM collection_items ci CROSS JOIN cards c ON c.oracle_id = ci.oracle_id LEFT JOIN printings p ON p.id = ci.printing_id`;
  const parts = pivots.map((id, slot) => sql`SELECT * FROM (SELECT ${slot} AS slot, ${columns} ${from} WHERE ci.oracle_id >= ${id} AND (${where}) ORDER BY ci.oracle_id LIMIT 1)`);
  // Slot -1: the first card of all, for an id that fell past your last one.
  parts.push(sql`SELECT * FROM (SELECT -1 AS slot, ${columns} ${from} WHERE (${where}) ORDER BY ci.oracle_id LIMIT 1)`);
  const rows = await db.all<Row & { slot: number }>(sql.join(parts, sql` UNION ALL `));
  const first = rows.find((r) => Number(r.slot) === -1);
  return pivots.flatMap((_, slot) => {
    const row = rows.find((r) => Number(r.slot) === slot) ?? first;
    return row ? [row] : [];
  });
}
