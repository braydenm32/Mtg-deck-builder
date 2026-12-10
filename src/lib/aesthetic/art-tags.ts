import { eq, inArray, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { isRemote, type Db } from "@/db/client";
import { artTags, meta } from "@/db/schema";
import { checkpointStatement, clearCheckpoint, outOfTime, readBulk, readCheckpoint, type RunControl } from "@/lib/cards/sync";
import { listBulkData } from "@/lib/scryfall/client";

/*
 * Scryfall's art tags: what each card's picture shows (vampire, moon, blood, castle, cute, creepy),
 * from Tagger, published as the art_tags download. Kept one row per tag (art_tags) and refreshed
 * with the card data, so a deck can be built around its pictures' subjects.
 *
 * Tags form a tree: "vampire" has narrower tags under it (baron-sengir, astarion, ...), whose
 * pictures count for it too (tagPictures).
 */

/** One tag as the download has it. */
type TagObject = {
  id: string;
  slug: string;
  label: string;
  type?: string;
  child_ids?: string[];
  aliases?: string[];
  taggings?: { illustration_id: string; weight?: string }[];
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A UUID as 22 base64url characters (16 bytes), to keep half a million picture IDs small. */
export function packId(uuid: string): string {
  const hex = uuid.replace(/-/g, "");
  let bits = "";
  for (const h of hex) bits += Number.parseInt(h, 16).toString(2).padStart(4, "0");
  bits += "0000"; // 128 bits -> 22 groups of 6 (132)
  let out = "";
  for (let i = 0; i < 132; i += 6) out += B64[Number.parseInt(bits.slice(i, i + 6), 2)];
  return out;
}

export function unpackId(packed: string): string {
  let bits = "";
  for (const ch of packed) bits += B64.indexOf(ch).toString(2).padStart(6, "0");
  let hex = "";
  for (let i = 0; i < 128; i += 4) hex += Number.parseInt(bits.slice(i, i + 4), 2).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const packIds = (ids: readonly string[]) => ids.map(packId).join("");
export function unpackIds(packed: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 22 <= packed.length; i += 22) out.push(unpackId(packed.slice(i, i + 22)));
  return out;
}

/** The tag list for the picker: [slug, label, pictures (its own and narrower tags'), aliases]. */
export type CatalogEntry = [slug: string, label: string, pictures: number, aliases: string[]];

const UPDATED_KEY = "bulk:art_tags:updated_at";
const CATALOG_KEY = "art-tags:catalog";
/** Tags with fewer pictures than this stay out of the picker (they still count under their parents). */
const CATALOG_MIN = 3;

/** Every tag's pictures, its own and its narrower tags', counted once. */
function pictureCounts(tags: TagObject[]): Map<string, number> {
  const byId = new Map(tags.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();
  const pictures = (t: TagObject, seen: Set<string>): Set<string> => {
    const had = memo.get(t.id);
    if (had) return had;
    const out = new Set((t.taggings ?? []).map((x) => x.illustration_id));
    seen.add(t.id);
    for (const c of t.child_ids ?? []) {
      const child = byId.get(c);
      if (child && !seen.has(c)) for (const p of pictures(child, seen)) out.add(p);
    }
    memo.set(t.id, out);
    return out;
  };
  return new Map(tags.map((t) => [t.slug, pictures(t, new Set()).size]));
}

export type ArtTagSyncOptions = {
  file?: string;
  maxAgeHours?: number;
  progress?: (m: string) => void;
  /** Time limit and heartbeat inside the app: a run that stops part way carries on from its checkpoint. */
  control?: RunControl;
};

/**
 * Download Scryfall's art tags into art_tags, unless the stored copy is current. Writes about 12,000
 * rows (a few hundred kilobytes each batch), then the picker's tag list in one meta row.
 */
export async function syncArtTags(db: Db, opts: ArtTagSyncOptions = {}): Promise<number | "fresh" | "paused"> {
  const progress = opts.progress ?? (() => {});
  let source = opts.file;
  let updatedAt = new Date().toISOString();
  /** Batches an earlier run already wrote from this same file, and the mark its rows carry. */
  let carryOn: { batches: number; stamp: string } | undefined;
  if (!source) {
    const item = (await listBulkData()).find((b) => b.type === "art_tags");
    if (!item) throw new Error("Scryfall bulk-data has no art_tags entry");
    source = item.jsonl_download_uri ?? item.download_uri;
    if (!source) throw new Error("Scryfall's art_tags entry has no download URL");
    updatedAt = item.updated_at;
    const [stored] = await db.select().from(meta).where(eq(meta.key, UPDATED_KEY));
    const resume = await readCheckpoint(db);
    if (resume?.stage === "art_tags" && resume.updatedAt === updatedAt && resume.stamp) carryOn = { batches: resume.rows, stamp: resume.stamp };
    else if (stored && opts.maxAgeHours !== undefined) {
      const ageH = (Date.now() - Date.parse(stored.value)) / 3_600_000;
      if (stored.value === updatedAt || ageH < opts.maxAgeHours) {
        progress(`art_tags: already up to date (${stored.value})`);
        if (resume?.stage === "art_tags") await clearCheckpoint(db);
        return "fresh";
      }
    }
  }
  progress(`art_tags: loading from ${source}`);
  const tags: TagObject[] = [];
  for await (const t of readBulk(source) as AsyncGenerator<unknown>) {
    const tag = t as TagObject;
    if (tag.type && tag.type !== "illustration") continue;
    tags.push(tag);
  }
  const slugOf = new Map(tags.map((t) => [t.id, t.slug]));
  const now = carryOn?.stamp ?? new Date().toISOString();
  const rows = tags.map((t) => ({
    slug: t.slug,
    label: t.label,
    illustrations: packIds((t.taggings ?? []).map((x) => x.illustration_id)),
    children: (t.child_ids ?? []).map((c) => slugOf.get(c)).filter((s): s is string => !!s),
    aliases: t.aliases ?? [],
    updatedAt: now,
  }));

  // Batches of about 1 MB, so one statement never carries a huge tag (digital-painting has 16,000 pictures) with a thousand others.
  const batches: (typeof rows)[] = [];
  let current: typeof rows = [];
  let size = 0;
  for (const r of rows) {
    if (current.length && (size + r.illustrations.length > 1_000_000 || current.length >= 500)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(r);
    size += r.illustrations.length;
  }
  if (current.length) batches.push(current);
  const upsert = (part: typeof rows) =>
    db
      .insert(artTags)
      .values(part)
      .onConflictDoUpdate({
        target: artTags.slug,
        set: { label: sql`excluded.label`, illustrations: sql`excluded.illustrations`, children: sql`excluded.children`, aliases: sql`excluded.aliases`, updatedAt: sql`excluded.updated_at` },
      });
  if (isRemote(db)) {
    if (carryOn) progress(`art_tags: carrying on after ${carryOn.batches} of ${batches.length} batches`);
    for (let i = carryOn?.batches ?? 0; i < batches.length; i++) {
      // Each batch notes how far the tags got, so a run cut off part way carries on from there.
      await db.batch([upsert(batches[i]), checkpointStatement(db, { stage: "art_tags", updatedAt, rows: i + 1, stamp: now })] as [BatchItem<"sqlite">, BatchItem<"sqlite">]);
      await opts.control?.beat?.();
      if (i + 1 < batches.length && outOfTime(opts.control)) {
        progress(`art_tags: paused after ${i + 1} of ${batches.length} batches`);
        return "paused";
      }
    }
  } else {
    await db.transaction(async (tx) => {
      for (const part of batches) await tx.insert(artTags).values(part).onConflictDoUpdate({
        target: artTags.slug,
        set: { label: sql`excluded.label`, illustrations: sql`excluded.illustrations`, children: sql`excluded.children`, aliases: sql`excluded.aliases`, updatedAt: sql`excluded.updated_at` },
      });
    });
  }
  // Tags Scryfall dropped.
  await db.delete(artTags).where(lt(artTags.updatedAt, now));

  const counts = pictureCounts(tags);
  const catalog: CatalogEntry[] = tags
    .map((t) => [t.slug, t.label, counts.get(t.slug) ?? 0, t.aliases ?? []] as CatalogEntry)
    .filter((e) => e[2] >= CATALOG_MIN)
    .sort((a, b) => b[2] - a[2] || a[0].localeCompare(b[0]));
  for (const [key, value] of [
    [CATALOG_KEY, JSON.stringify(catalog)],
    [UPDATED_KEY, updatedAt],
  ]) {
    await db.insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  }
  catalogCache = undefined;
  if ((await readCheckpoint(db))?.stage === "art_tags") await clearCheckpoint(db);
  progress(`art_tags: ${rows.length.toLocaleString()} tags done`);
  return rows.length;
}

/** Has the art tag download run on this database? */
export async function artTagsLoaded(db: Db): Promise<boolean> {
  const [row] = await db.select({ key: meta.key }).from(meta).where(eq(meta.key, UPDATED_KEY));
  return !!row;
}

let catalogCache: { at: number; list: CatalogEntry[] } | undefined;

/** The picker's tag list (one meta row, kept in memory for ten minutes). */
export async function artTagCatalog(db: Db): Promise<CatalogEntry[]> {
  if (catalogCache && Date.now() - catalogCache.at < 600_000) return catalogCache.list;
  const [row] = await db.select().from(meta).where(eq(meta.key, CATALOG_KEY));
  const list = row ? (JSON.parse(row.value) as CatalogEntry[]) : [];
  catalogCache = { at: Date.now(), list };
  return list;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Tags matching what you typed: whole name first, then starts-with, then a word starting with it; more pictures first. */
export function searchCatalog(list: readonly CatalogEntry[], q: string, limit = 12): CatalogEntry[] {
  const needle = norm(q);
  if (!needle) return list.slice(0, limit);
  const rank = (e: CatalogEntry) => {
    const names = [e[1], e[0], ...e[3]].map(norm);
    if (names.some((n) => n === needle)) return 0;
    if (names.some((n) => n.startsWith(needle))) return 1;
    if (names.some((n) => n.split(" ").some((w) => w.startsWith(needle)))) return 2;
    if (names.some((n) => n.includes(needle))) return 3;
    return 9;
  };
  return list
    .map((e) => ({ e, r: rank(e) }))
    .filter((x) => x.r < 9)
    .sort((a, b) => a.r - b.r || b.e[2] - a.e[2])
    .slice(0, limit)
    .map((x) => x.e);
}

/** The labels of tags by slug ("full-moon" -> "full moon"), for chips and reasons. */
export async function tagLabels(db: Db, slugs: readonly string[]): Promise<Map<string, string>> {
  if (!slugs.length) return new Map();
  const rows = await db.select({ slug: artTags.slug, label: artTags.label }).from(artTags).where(inArray(artTags.slug, [...slugs]));
  return new Map(rows.map((r) => [r.slug, r.label]));
}

/**
 * Every picture (artwork ID) with any of these tags or a tag under them, with the tags (of those
 * asked for) it counts under. A few small queries per tag: a tag's row, then its narrower tags'.
 */
export async function tagPictures(db: Db, slugs: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const root of new Set(slugs)) {
    const seen = new Set<string>();
    let next = [root];
    // The tree is a few levels deep; stop after eight just in case of a loop.
    for (let depth = 0; next.length && depth < 8; depth++) {
      next.forEach((s) => seen.add(s));
      const rows: { illustrations: string; children: string[] | null }[] = [];
      for (let i = 0; i < next.length; i += 200) {
        rows.push(...(await db.select({ illustrations: artTags.illustrations, children: artTags.children }).from(artTags).where(inArray(artTags.slug, next.slice(i, i + 200)))));
      }
      for (const r of rows)
        for (const id of unpackIds(r.illustrations)) {
          const had = out.get(id);
          if (!had) out.set(id, [root]);
          else if (!had.includes(root)) had.push(root);
        }
      next = [...new Set(rows.flatMap((r) => r.children ?? []))].filter((s) => !seen.has(s));
    }
  }
  return out;
}
