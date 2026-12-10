import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { decks, vibes } from "@/db/schema";
import type { BuildSettings } from "@/lib/deck/status";
import { embedText } from "./clip-text";
import { decksWithVibe, encodeEmbedding, getVibe, type Vibe } from "./store";

/*
 * Making and changing vibes: the phrase goes through CLIP's text encoder (src/lib/vibes/clip-text.ts)
 * once, and the result is stored. Only the /api/vibes routes import this, so only they carry the
 * text model's files.
 */

const now = () => new Date().toISOString();

/** The phrase is tried in a few wordings and averaged, which keeps lettering and odd crops out of the top. */
const TEMPLATES = ["{}", "fantasy art, {}", "a {} fantasy illustration", "{} artwork"];

/** Slang CLIP doesn't know, in words it does. */
const SLANG: [RegExp, string][] = [[/\bthirst(y|[ -]?traps?)?\b/gi, "sexy, seductive and attractive"]];

export const expandPhrase = (phrase: string) => SLANG.reduce((p, [re, words]) => p.replace(re, words), phrase.trim());

/** The phrase's embedding: the average of its wordings, length 1. */
export async function embedPhrase(phrase: string): Promise<Float32Array> {
  const text = expandPhrase(phrase);
  const sum = new Float32Array(512);
  for (const t of TEMPLATES) {
    const e = await embedText(t.replace("{}", text));
    for (let i = 0; i < sum.length; i++) sum[i] += e[i];
  }
  let norm = 0;
  for (const v of sum) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < sum.length; i++) sum[i] /= norm;
  return sum;
}

/** Save a vibe. `name` is what it's called (a ready-made one's short name); the phrase by default. */
export async function createVibe(db: Db, phrase: string, name?: string): Promise<Vibe> {
  const p = phrase.trim();
  const [v] = await db
    .insert(vibes)
    .values({ name: name?.trim() || p, phrase: p, embedding: encodeEmbedding(await embedPhrase(p)), createdAt: now(), updatedAt: now() })
    .returning();
  return v;
}

/** New wording (a new embedding; decks using it show the new name), or thumbs. */
export async function updateVibe(db: Db, id: number, change: { phrase?: string; like?: string; dislike?: string; clear?: string }): Promise<Vibe | undefined> {
  const v = await getVibe(db, id);
  if (!v) return undefined;
  const set: Partial<Vibe> = { updatedAt: now() };
  if (change.phrase !== undefined && change.phrase.trim() && change.phrase.trim() !== v.phrase) {
    const p = change.phrase.trim();
    // Rewording renames it too (the words are its name now), and decks using it show the new name.
    Object.assign(set, { name: p, phrase: p, embedding: encodeEmbedding(await embedPhrase(p)) });
    for (const d of await decksWithVibe(db, id)) {
      const s = d.settings as BuildSettings;
      await db
        .update(decks)
        .set({ settings: { ...s, aesthetic: { ...s.aesthetic, vibe: { id, name: p } } } })
        .where(eq(decks.id, d.id));
    }
  }
  const pick = change.like ?? change.dislike ?? change.clear;
  if (pick) {
    set.likes = v.likes.filter((x) => x !== pick);
    set.dislikes = v.dislikes.filter((x) => x !== pick);
    if (change.like) set.likes.push(pick);
    if (change.dislike) set.dislikes.push(pick);
  }
  const [out] = await db.update(vibes).set(set).where(eq(vibes.id, id)).returning();
  return out;
}

