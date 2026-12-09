import { desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, decks, printings, vibes } from "@/db/schema";
import type { BuildSettings } from "@/lib/deck/status";
import { artIndex, type ArtIndex } from "./art-index";
import { vibeScores, type VibeScores } from "./score";

/*
 * Saved vibes: reading and deleting them, and each artwork's fit for the builder and the Look tab
 * (kept in memory per vibe version). Making and changing one (CLIP's text encoder) is in edit.ts,
 * so only the routes that do that carry the text model.
 */

export type Vibe = typeof vibes.$inferSelect;

export const encodeEmbedding = (e: Float32Array) => Buffer.from(e.buffer, e.byteOffset, e.byteLength).toString("base64");
export function decodeEmbedding(s: string): Float32Array {
  const b = Buffer.from(s, "base64");
  const out = new Float32Array(b.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = b.readFloatLE(i * 4);
  return out;
}


export async function listVibes(db: Db): Promise<Vibe[]> {
  return db.select().from(vibes).orderBy(desc(vibes.updatedAt));
}

export async function getVibe(db: Db, id: number): Promise<Vibe | undefined> {
  const [v] = await db.select().from(vibes).where(eq(vibes.id, id));
  return v;
}

/** Decks whose look uses this vibe. */
export async function decksWithVibe(db: Db, id: number) {
  const rows = await db.select({ id: decks.id, settings: decks.settings }).from(decks);
  return rows.filter((d) => (d.settings as BuildSettings | null)?.aesthetic?.vibe?.id === id);
}

/** Delete a vibe, and take it off the decks that used it. */
export async function deleteVibe(db: Db, id: number): Promise<void> {
  for (const d of await decksWithVibe(db, id)) {
    const s = d.settings as BuildSettings;
    const { vibe: _gone, ...rest } = s.aesthetic ?? {};
    void _gone;
    await db
      .update(decks)
      .set({ settings: { ...s, aesthetic: rest } })
      .where(eq(decks.id, d.id));
  }
  await db.delete(vibes).where(eq(vibes.id, id));
}

const cache = new Map<string, VibeScores>();

/** Each artwork's fit for a vibe (kept per vibe version, a few at a time), or undefined without the artwork index. */
export function vibeFits(v: Vibe, index: ArtIndex | null = artIndex()): VibeScores | undefined {
  if (!index) return undefined;
  const key = `${v.id}:${v.updatedAt}:${v.embedding.length}:${index.size}`;
  const had = cache.get(key);
  if (had) return had;
  const s = vibeScores(index, { embedding: decodeEmbedding(v.embedding), likes: v.likes, dislikes: v.dislikes });
  for (const k of cache.keys()) if (k.startsWith(`${v.id}:`)) cache.delete(k);
  if (cache.size >= 8) cache.delete(cache.keys().next().value!);
  cache.set(key, s);
  return s;
}

export type VibeArt = { illustrationId: string; oracleId: string; name: string; image: string | null; fit: number; vote: "like" | "dislike" | null };

/** Art crop URL from a card image URL (same path, art_crop instead of normal). */
const artCrop = (url: string | null) => (url ? url.replace("/normal/", "/art_crop/") : null);

/**
 * The artworks most in the vibe (of every card, or only ones you own), best first, for the Vibes
 * page: `offset`..`offset + limit`, with a picture for each (one printing per artwork).
 */
export async function vibeArt(db: Db, v: Vibe, opts: { mine?: boolean; offset?: number; limit?: number } = {}): Promise<{ art: VibeArt[]; total: number; index: boolean }> {
  const index = artIndex();
  const s = index && vibeFits(v, index);
  if (!index || !s) return { art: [], total: 0, index: false };
  let rows: number[];
  if (opts.mine) {
    const mine = await db
      .selectDistinct({ ill: printings.illustrationId })
      .from(collectionItems)
      .innerJoin(printings, eq(printings.id, collectionItems.printingId));
    rows = mine.map((m) => (m.ill ? index.row.get(m.ill) : undefined)).filter((r): r is number => r !== undefined);
  } else {
    rows = Array.from({ length: index.size }, (_, i) => i);
  }
  const votes = new Map<string, "like" | "dislike">([...v.likes.map((x) => [x, "like"] as const), ...v.dislikes.map((x) => [x, "dislike"] as const)]);
  rows.sort((a, b) => s.score[b] - s.score[a]);
  const total = rows.length;
  const page = rows.slice(opts.offset ?? 0, (opts.offset ?? 0) + (opts.limit ?? 24));
  const ills = page.map((r) => index.ids[r]);
  const pics = new Map<string, { oracleId: string; name: string; image: string | null }>();
  if (ills.length) {
    const prints = await db
      .select({ ill: printings.illustrationId, oracleId: printings.oracleId, name: printings.name, image: printings.imageNormal, lang: printings.lang })
      .from(printings)
      .where(inArray(printings.illustrationId, ills));
    for (const p of prints) if (p.ill && (!pics.has(p.ill) || p.lang === "en")) pics.set(p.ill, { oracleId: p.oracleId, name: p.name, image: artCrop(p.image) });
  }
  return {
    art: page.map((r) => {
      const id = index.ids[r];
      const p = pics.get(id);
      return { illustrationId: id, oracleId: p?.oracleId ?? index.oracleOf(r), name: p?.name ?? "", image: p?.image ?? null, fit: s.fit[r], vote: votes.get(id) ?? null };
    }),
    total,
    index: true,
  };
}
