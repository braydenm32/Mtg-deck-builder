import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { isRemote, type Db } from "@/db/client";
import { meta, oracleTags } from "@/db/schema";
import { checkpointStatement, clearCheckpoint, outOfTime, readBulk, readCheckpoint, type RunControl } from "@/lib/cards/sync";
import { listBulkData } from "@/lib/scryfall/client";
import { readMeta } from "@/lib/meta";
import { cardNameRows } from "./name-cache";
import { NON_DECK_LAYOUTS } from "./rows";

/*
 * Scryfall's oracle tags: what each card does (removal, ramp, mass-bounce, sacrifice-outlet...), from
 * Tagger, published as the oracle_tags download (about 6 MB gzipped, 4,600 tags, 243,000 taggings).
 *
 * Kept two ways, each read with one row:
 * - oracle_tags: one row per tag with the oracle IDs of its cards and of every tag under it (removal
 *   has no cards of its own but 56 narrower tags), for `otag:removal` in the Collection search and
 *   when adding a card to a deck.
 * - cards.otags / cards.tagger_roles: a card's own tags, and the deck jobs they give it (ramp, draw,
 *   removal...), as a second opinion beside the app's own reading of the rules text (roles.ts), and
 *   to match a missing card with one of yours that does the same job (stand-ins.ts).
 *
 * A refresh writes only what changed: tags whose cards or name changed, and cards whose tags changed
 * (the first download writes every tag and every tagged card once: about 4,600 + 30,000 rows).
 */

/** One tag as the download has it. */
export type TagObject = {
  id: string;
  slug: string;
  label: string;
  type?: string;
  child_ids?: string[];
  taggings?: { oracle_id: string }[];
};

/**
 * The deck jobs (src/lib/deck/roles.ts) as Tagger's tags give them: a card with any of `any` (or a tag
 * under one) and none of `not`. The same reading scripts/eval-roles.mts measures the app against.
 */
export const TAGGER_ROLES: Record<string, { any: string[]; not?: string[] }> = {
  ramp: { any: ["ramp"] },
  draw: { any: ["draw"] },
  removal: { any: ["removal"], not: ["counterspell", "sweeper"] },
  wipe: { any: ["sweeper"] },
  tutor: { any: ["tutor"], not: ["tutor-land"] },
  counter: { any: ["counterspell"] },
  protection: { any: ["gives-protection", "phasing", "gives-hexproof", "gives-indestructible", "gives-shroud"] },
  recursion: { any: ["recursion"], not: ["self-recursion"] },
};

export type TagRow = { slug: string; label: string; cards: string[]; size: number };
export type CardTags = { tags: string[]; roles: string[] };

/** Every tag's cards (its own and its narrower tags'), and each card's own tags and Tagger jobs. */
export function readTags(tags: readonly TagObject[]): { rows: TagRow[]; byCard: Map<string, CardTags> } {
  const list = tags.filter((t) => !t.type || t.type === "oracle");
  const byId = new Map(list.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();
  const cardsOf = (t: TagObject, seen: Set<string>): Set<string> => {
    const had = memo.get(t.id);
    if (had) return had;
    seen.add(t.id);
    const out = new Set((t.taggings ?? []).map((x) => x.oracle_id));
    for (const c of t.child_ids ?? []) {
      const child = byId.get(c);
      if (child && !seen.has(c)) for (const id of cardsOf(child, seen)) out.add(id);
    }
    memo.set(t.id, out);
    return out;
  };
  const rows: TagRow[] = list.map((t) => {
    const cards = [...cardsOf(t, new Set())].sort();
    return { slug: t.slug, label: t.label, cards, size: cards.length };
  });
  const bySlug = new Map(rows.map((r) => [r.slug, new Set(r.cards)]));
  const inAny = (slugs: readonly string[] = [], id: string) => slugs.some((s) => bySlug.get(s)?.has(id));

  const byCard = new Map<string, CardTags>();
  for (const t of list)
    for (const x of t.taggings ?? []) {
      const c = byCard.get(x.oracle_id) ?? { tags: [], roles: [] };
      if (!c.tags.includes(t.slug)) c.tags.push(t.slug);
      byCard.set(x.oracle_id, c);
    }
  for (const [id, c] of byCard) {
    c.tags.sort();
    c.roles = Object.entries(TAGGER_ROLES)
      .filter(([, r]) => inAny(r.any, id) && !inAny(r.not, id))
      .map(([role]) => role);
  }
  return { rows, byCard };
}

const UPDATED_KEY = "bulk:oracle_tags:updated_at";
/** Cards whose tags go in one statement. */
const CARD_CHUNK = 2000;

export type OracleTagSyncOptions = {
  /** A local copy of the download (tests, scripts), instead of asking Scryfall. */
  file?: string;
  /** The tags themselves (tests). */
  tags?: readonly TagObject[];
  maxAgeHours?: number;
  progress?: (m: string) => void;
  control?: RunControl;
};

export type OracleTagSyncResult = { tags: number; cards: number; written: { tags: number; cards: number } } | "fresh" | "paused";

/**
 * Download Scryfall's oracle tags into oracle_tags and the cards' otags / tagger_roles, unless the
 * stored copy is current. Goes in steps (tag batches of about 1 MB, then card chunks), noting each
 * step in the download's checkpoint, so a run cut off part way carries on. Every step only writes
 * rows that changed, so carrying on (or a refresh of the same file) writes nothing twice.
 */
export async function syncOracleTags(db: Db, opts: OracleTagSyncOptions = {}): Promise<OracleTagSyncResult> {
  const progress = opts.progress ?? (() => {});
  let source = opts.file;
  let updatedAt = new Date().toISOString();
  let carryOn = 0;
  if (!source && !opts.tags) {
    const item = (await listBulkData()).find((b) => b.type === "oracle_tags");
    if (!item) throw new Error("Scryfall bulk-data has no oracle_tags entry");
    source = item.jsonl_download_uri ?? item.download_uri;
    if (!source) throw new Error("Scryfall's oracle_tags entry has no download URL");
    updatedAt = item.updated_at;
    const [stored, resume] = await Promise.all([readMeta(db, UPDATED_KEY), readCheckpoint(db)]);
    if (resume?.stage === "oracle_tags" && resume.updatedAt === updatedAt) carryOn = resume.rows;
    else if (stored && opts.maxAgeHours !== undefined) {
      const ageH = (Date.now() - Date.parse(stored)) / 3_600_000;
      if (stored === updatedAt || ageH < opts.maxAgeHours) {
        progress(`oracle_tags: already up to date (${stored})`);
        if (resume?.stage === "oracle_tags") await clearCheckpoint(db);
        return "fresh";
      }
    }
  }
  let tags: readonly TagObject[] = opts.tags ?? [];
  if (!opts.tags) {
    progress(`oracle_tags: loading from ${source}`);
    const read: TagObject[] = [];
    for await (const t of readBulk(source!) as AsyncGenerator<unknown>) read.push(t as TagObject);
    tags = read;
  }
  const { rows, byCard } = readTags(tags);

  // Tag rows in batches of about 1 MB (triggered-ability alone has 17,000 cards).
  const tagBatches: TagRow[][] = [];
  let current: TagRow[] = [];
  let size = 0;
  for (const r of rows) {
    if (current.length && (size + r.size > 25_000 || current.length >= 400)) {
      tagBatches.push(current);
      current = [];
      size = 0;
    }
    current.push(r);
    size += r.size;
  }
  if (current.length) tagBatches.push(current);
  const cardEntries = [...byCard];
  const cardChunks = Array.from({ length: Math.ceil(cardEntries.length / CARD_CHUNK) }, (_, i) => cardEntries.slice(i * CARD_CHUNK, (i + 1) * CARD_CHUNK));

  const written = { tags: 0, cards: 0 };
  // Only rows that changed are written; rowsAffected counts them.
  const upsertTags = (part: TagRow[]) =>
    db
      .insert(oracleTags)
      .values(part)
      .onConflictDoUpdate({
        target: oracleTags.slug,
        set: { label: sql`excluded.label`, cards: sql`excluded.cards`, size: sql`excluded.size` },
        setWhere: sql`${oracleTags.label} IS NOT excluded.label OR ${oracleTags.cards} IS NOT excluded.cards`,
      });
  const updateCards = (part: [string, CardTags][]) => {
    const value = JSON.stringify(Object.fromEntries(part.map(([id, c]) => [id, { t: c.tags, r: c.roles.length ? c.roles : null }])));
    return db.run(sql`
      UPDATE cards SET otags = json_extract(j.value, '$.t'), tagger_roles = json_extract(j.value, '$.r')
      FROM json_each(${value}) AS j
      WHERE cards.oracle_id = j.key
        AND (cards.otags IS NOT json_extract(j.value, '$.t') OR cards.tagger_roles IS NOT json_extract(j.value, '$.r'))`);
  };
  type Step = { kind: "tags"; part: TagRow[] } | { kind: "cards"; part: [string, CardTags][] };
  const steps: Step[] = [...tagBatches.map((part) => ({ kind: "tags" as const, part })), ...cardChunks.map((part) => ({ kind: "cards" as const, part }))];
  const affected = (r: unknown) => Number((r as { rowsAffected?: number })?.rowsAffected ?? 0);
  const count = (s: Step, r: unknown) => (s.kind === "tags" ? (written.tags += affected(r)) : (written.cards += affected(r)));

  if (isRemote(db)) {
    if (carryOn) progress(`oracle_tags: carrying on after ${carryOn} of ${steps.length} steps`);
    for (let i = carryOn; i < steps.length; i++) {
      const s = steps[i];
      const write = s.kind === "tags" ? upsertTags(s.part) : updateCards(s.part);
      const [r] = await db.batch([write, checkpointStatement(db, { stage: "oracle_tags", updatedAt, rows: i + 1 })] as [BatchItem<"sqlite">, BatchItem<"sqlite">]);
      count(s, r);
      await opts.control?.beat?.();
      if (i + 1 < steps.length && outOfTime(opts.control)) {
        progress(`oracle_tags: paused after ${i + 1} of ${steps.length} steps`);
        return "paused";
      }
    }
  } else {
    for (const s of steps) count(s, await (s.kind === "tags" ? upsertTags(s.part) : updateCards(s.part)));
  }
  // Tags Scryfall dropped, and cards no tag names any more.
  const slugs = JSON.stringify(rows.map((r) => r.slug));
  const ids = JSON.stringify(cardEntries.map(([id]) => id));
  await db.run(sql`DELETE FROM oracle_tags WHERE slug NOT IN (SELECT value FROM json_each(${slugs}))`);
  await db.run(sql`UPDATE cards SET otags = NULL, tagger_roles = NULL WHERE otags IS NOT NULL AND oracle_id NOT IN (SELECT value FROM json_each(${ids}))`);
  await db.insert(meta).values({ key: UPDATED_KEY, value: updatedAt }).onConflictDoUpdate({ target: meta.key, set: { value: updatedAt } });
  if ((await readCheckpoint(db))?.stage === "oracle_tags") await clearCheckpoint(db);
  progress(`oracle_tags: ${rows.length.toLocaleString()} tags, ${byCard.size.toLocaleString()} cards; wrote ${written.tags} tags and ${written.cards} cards`);
  return { tags: rows.length, cards: byCard.size, written };
}

/** Has the oracle tag download run on this database? */
export async function oracleTagsLoaded(db: Db): Promise<boolean> {
  return (await readMeta(db, UPDATED_KEY)) !== undefined;
}

/** A tag as typed after otag: ("Mass Bounce", "mass_bounce" -> "mass-bounce"). */
export function tagSlug(typed: string): string {
  return typed
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** A tag's cards (its own and its narrower tags'), or undefined when there's no such tag. One row read. */
export async function tagCards(db: Db, typed: string): Promise<{ slug: string; label: string; cards: string[] } | undefined> {
  const slug = tagSlug(typed);
  if (!slug) return undefined;
  const [row] = await db.select({ slug: oracleTags.slug, label: oracleTags.label, cards: oracleTags.cards }).from(oracleTags).where(sql`${oracleTags.slug} = ${slug}`);
  return row;
}

export type TagHit = { oracleId: string; name: string; typeLine: string };

/**
 * Cards with a tag (or a narrower one) that a deck of `identity` can play, the ones you own first,
 * then the most played: for otag: when adding a card to a deck. One tag row and one read of which
 * of them you own; names and colours come from the card list kept in memory.
 */
export async function tagSearch(db: Db, typed: string, identity: string, limit = 40): Promise<{ tag?: { slug: string; label: string }; cards: TagHit[] }> {
  const slug = tagSlug(typed);
  if (!slug) return { cards: [] };
  const [tag, owned, list] = await Promise.all([
    tagCards(db, slug),
    db.all<{ id: string }>(sql`SELECT DISTINCT ci.oracle_id AS id FROM collection_items ci
      WHERE ci.oracle_id IN (SELECT value FROM oracle_tags ot, json_each(ot.cards) WHERE ot.slug = ${slug})`),
    cardNameRows(db),
  ]);
  if (!tag) return { cards: [] };
  const ids = new Set(tag.cards);
  const mine = new Set(owned.map((o) => o.id));
  const fits = (ci: string) => [...ci].every((c) => identity.includes(c));
  const cards = list
    .filter((c) => ids.has(c.oracleId) && c.legalCommander === "legal" && fits(c.colorIdentity) && !NON_DECK_LAYOUTS.includes(c.layout))
    .sort((a, b) => Number(mine.has(b.oracleId)) - Number(mine.has(a.oracleId)) || (a.edhrecRank ?? Infinity) - (b.edhrecRank ?? Infinity) || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((c) => ({ oracleId: c.oracleId, name: c.name, typeLine: c.typeLine }));
  return { tag: { slug: tag.slug, label: tag.label }, cards };
}
