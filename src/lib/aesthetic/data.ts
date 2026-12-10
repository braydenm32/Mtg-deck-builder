import { inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, printings } from "@/db/schema";
import { tagPictures } from "./art-tags";
import { artistOf, copyLooks, lookLabel } from "./looks";
import { aestheticLabel, FITS, hasAesthetic, lookFit, strengthOf, tagLabel, type Aesthetic, type Strength } from "./settings";
import { artIndex } from "@/lib/vibes/art-index";
import { getVibe, vibeFits } from "@/lib/vibes/store";

/*
 * Server side of deck looks: how well your copies and a card's printings fit a deck's look. Reads
 * only your collection's printings (by ID) and the card rows the builder already loads, never the
 * whole printings table.
 */

const chunks = <T,>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** A copy you hold, as far as looks go. */
export type HeldCopy = { id: number; printingId: string; finish: string };

/** What decides whether a copy or printing fits: its looks (with the copy's finish) and its picture. */
export type Art = { looks: string[]; illustrationId: string | null };

/**
 * The looks and picture of each stack's copies (printing looks with foil/etched as the copy's
 * finish), by stack ID: of the given stacks, or of every stack you own (one query) when left out.
 */
export async function copyArtOf(db: Db, stacks?: readonly HeldCopy[]): Promise<Map<number, Art>> {
  if (!stacks) {
    const rows = await db
      .select({ id: collectionItems.id, finish: collectionItems.finish, looks: printings.looks, illustrationId: printings.illustrationId })
      .from(collectionItems)
      .innerJoin(printings, sql`${printings.id} = ${collectionItems.printingId}`);
    return new Map(rows.map((r) => [r.id, { looks: copyLooks(r.looks ?? [], r.finish), illustrationId: r.illustrationId }]));
  }
  const ids = [...new Set(stacks.map((s) => s.printingId))];
  const art = new Map<string, { looks: string[]; illustrationId: string | null }>();
  for (const part of chunks(ids, 400)) {
    const rows = await db.select({ id: printings.id, looks: printings.looks, illustrationId: printings.illustrationId }).from(printings).where(inArray(printings.id, part));
    for (const r of rows) art.set(r.id, { looks: r.looks ?? [], illustrationId: r.illustrationId });
  }
  return new Map(
    stacks.map((s) => {
      const a = art.get(s.printingId);
      return [s.id, { looks: copyLooks(a?.looks ?? [], s.finish), illustrationId: a?.illustrationId ?? null }];
    }),
  );
}

/** Fits for the builder and the Look tab: of a copy you hold (by stack), a printing, and a card's best printing. */
export type LookFitter = {
  label: string;
  strength: Strength;
  /** 0..1 for one of your stacks; 0 for a stack it wasn't given. */
  stack: (stackId: number) => number;
  /** 0..1 for a printing (its looks as printed: foil counts when it comes in foil). */
  printing: (p: { looks?: string[] | null; illustrationId?: string | null }) => number;
  /** 0..1 for the best printing of a card. */
  card: (card: { oracleId: string; looks?: string[] | null }) => number;
  /**
   * With a vibe: how strongly the card's most-in-the-vibe artwork has it (a z-score over every
   * artwork; above about 2 is the top 2%), for ranking cards that all fit. 0 without a vibe.
   */
  vibeStrength: (oracleId: string) => number;
  /** What a stack or printing has that the deck asks for, as labels: "Full art", "vampire". */
  matched: (what: number | { looks?: string[] | null; illustrationId?: string | null }) => string[];
};

/**
 * The fitter for a deck's look over the given stacks (every stack you own when left out), or
 * undefined when the deck has no look. With art tags it reads the tags' rows and the printings
 * with those pictures (a few hundred to a few thousand rows), never the whole printings table.
 */
export async function lookFitter(db: Db, aesthetic: Aesthetic | null | undefined, stacks?: readonly HeldCopy[]): Promise<LookFitter | undefined> {
  if (!hasAesthetic(aesthetic)) return undefined;
  const tags = aesthetic.tags ?? [];
  const [byStack, pictures, vibe] = await Promise.all([
    copyArtOf(db, stacks),
    tags.length ? tagPictures(db, tags) : Promise.resolve(new Map<string, string[]>()),
    aesthetic.vibe ? getVibe(db, aesthetic.vibe.id) : Promise.resolve(undefined),
  ]);
  const tagged = (ill: string | null | undefined) => !!ill && pictures.has(ill);
  // With a vibe: each artwork's fit from the artwork index (an artwork it doesn't know fits 0).
  const index = vibe ? await artIndex() : null;
  const scores = vibe && index ? vibeFits(vibe, index) : undefined;
  const vibeOf = (ill: string | null | undefined) => {
    const r = ill && index ? index.row.get(ill) : undefined;
    return r !== undefined && scores ? scores.fit[r] : 0;
  };
  const printingFit = (p: { looks?: string[] | null; illustrationId?: string | null }) => lookFit(aesthetic, p.looks ?? [], tagged(p.illustrationId), vibeOf(p.illustrationId));
  const fit = new Map([...byStack].map(([id, art]) => [id, printingFit(art)]));

  // A card's best printing. With art tags, through its printings with a tagged picture (exact).
  // With a vibe alone, through its artworks in the index (with looks too, the card's looks stand
  // in for the printing's: close, as most cards' look printings share their art).
  let cardFit: ((c: { oracleId: string; looks?: string[] | null }) => number) | undefined;
  if (tags.length) {
    const best = new Map<string, number>();
    for (const part of chunks([...pictures.keys()], 400)) {
      const rows = await db
        .select({ oracleId: printings.oracleId, looks: printings.looks, illustrationId: printings.illustrationId })
        .from(printings)
        .where(inArray(printings.illustrationId, part));
      for (const r of rows) best.set(r.oracleId, Math.max(best.get(r.oracleId) ?? 0, printingFit(r)));
    }
    cardFit = (c) => best.get(c.oracleId) ?? 0;
  } else if (aesthetic.vibe) {
    cardFit = (c) => {
      if (!index || !scores) return 0;
      let v = 0;
      for (const r of index.rowsOf(c.oracleId)) v = Math.max(v, scores.fit[r]);
      return lookFit(aesthetic, c.looks ?? [], true, v);
    };
  }
  const wanted = new Set(aesthetic.looks ?? []);
  const matched = (art: { looks?: string[] | null; illustrationId?: string | null } | undefined) =>
    art
      ? [
          ...(art.looks ?? []).filter((l) => wanted.has(l)).map(lookLabel),
          ...(art.illustrationId ? (pictures.get(art.illustrationId) ?? []) : []).map(tagLabel),
          ...(aesthetic.vibe && vibeOf(art.illustrationId) >= FITS ? [aesthetic.vibe.name] : []),
        ]
      : [];
  return {
    label: aestheticLabel(aesthetic),
    strength: strengthOf(aesthetic),
    stack: (id) => fit.get(id) ?? 0,
    printing: printingFit,
    card: cardFit ?? ((c) => lookFit(aesthetic, c.looks ?? [], true)),
    matched: (what) => matched(typeof what === "number" ? byStack.get(what) : what),
    vibeStrength: (oracleId) => {
      if (!index || !scores) return 0;
      let v = -Infinity;
      for (const r of index.rowsOf(oracleId)) v = Math.max(v, scores.score[r]);
      return Number.isFinite(v) ? v : 0;
    },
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
