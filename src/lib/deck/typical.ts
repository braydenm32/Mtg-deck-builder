import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { edhrecCache, type EdhrecPageSummary, type TypicalDeck } from "@/db/schema";

/*
 * The few numbers of an EDHREC commander page that other screens need, kept beside the page
 * (edhrec_cache.summary) so they can be read many at once without the page itself (about 100 KB):
 * the 100 cards its decks play most (Find a commander's "ready to build"), and the typical deck's
 * land, type, curve and bracket numbers (the Overview's Health).
 */

export type { EdhrecPageSummary, TypicalDeck };

/** How many of the most played cards make "a typical deck" for ready to build. */
export const TOP_CARDS = 100;
const BASICS = new Set(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes", "Snow-Covered Plains", "Snow-Covered Island", "Snow-Covered Swamp", "Snow-Covered Mountain", "Snow-Covered Forest"]);
const TYPES = ["creature", "instant", "sorcery", "artifact", "enchantment", "planeswalker", "battle"] as const;

type RawCardview = { name?: string; num_decks?: number; potential_decks?: number; inclusion?: number };
type RawPage = Record<string, unknown> & {
  panels?: { mana_curve?: Record<string, number> };
  bracket_counts?: Record<string, number>;
  container?: { json_dict?: { card?: { num_decks?: number }; cardlists?: { cardviews?: RawCardview[] }[] } };
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** A commander page's summary, or undefined for a page that isn't a commander page. */
export function summarizePage(raw: unknown): EdhrecPageSummary | undefined {
  const page = raw as RawPage | undefined;
  const lists = page?.container?.json_dict?.cardlists;
  if (!lists) return undefined;
  const share = new Map<string, number>();
  for (const list of lists)
    for (const cv of list.cardviews ?? []) {
      if (!cv?.name || share.has(cv.name) || BASICS.has(cv.name)) continue;
      const potential = cv.potential_decks ?? 0;
      share.set(cv.name, potential > 0 ? (cv.num_decks ?? 0) / potential : (cv.inclusion ?? 0) / 100);
    }
  const top = [...share]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_CARDS)
    .map(([name]) => name);
  const types: Record<string, number> = {};
  for (const t of TYPES) {
    const v = num(page?.[t]);
    if (v !== undefined) types[t] = v;
  }
  const curve = Array.from({ length: 8 }, () => 0);
  for (const [mv, n] of Object.entries(page?.panels?.mana_curve ?? {})) {
    const i = Number(mv);
    if (Number.isFinite(i) && num(n) !== undefined) curve[Math.min(7, Math.max(0, Math.floor(i)))] += n;
  }
  const brackets: Record<string, number> = {};
  for (const [b, n] of Object.entries(page?.bracket_counts ?? {})) if (num(n) !== undefined) brackets[b] = n;
  const typical: TypicalDeck = {
    decks: page?.container?.json_dict?.card?.num_decks ?? 0,
    ...(num(page?.land) ? { lands: num(page?.land) } : {}),
    ...(num(page?.basic) !== undefined ? { basics: num(page?.basic) } : {}),
    ...(num(page?.nonbasic) !== undefined ? { nonbasics: num(page?.nonbasic) } : {}),
    types,
    curve,
    brackets,
  };
  return { top, typical };
}

/**
 * Summaries of cached pages by key (only pages EDHREC has; a page it doesn't is left out). A page
 * cached before summaries existed is read once more and its summary saved, so it's quick next time.
 */
export async function pageSummaries(db: Db, keys: readonly string[], opts: { answered?: Set<string> } = {}): Promise<Map<string, EdhrecPageSummary>> {
  const out = new Map<string, EdhrecPageSummary>();
  const wanted = [...new Set(keys)];
  const chunks = Array.from({ length: Math.ceil(wanted.length / 200) }, (_, i) => wanted.slice(i * 200, (i + 1) * 200));
  const rows = (
    await Promise.all(
      chunks.map((part) =>
        db
          .select({
            key: edhrecCache.key,
            status: edhrecCache.status,
            summary: edhrecCache.summary,
            // The page itself only when its summary is still to be worked out.
            json: sql<string | null>`CASE WHEN ${edhrecCache.summary} IS NULL AND ${edhrecCache.status} = 200 THEN ${edhrecCache.json} END`,
          })
          .from(edhrecCache)
          .where(inArray(edhrecCache.key, part)),
      ),
    )
  ).flat();
  const backfill: { key: string; summary: EdhrecPageSummary }[] = [];
  for (const r of rows) {
    // Every key EDHREC has answered for, a page or "no such page" (`answered`), so it isn't asked again.
    opts.answered?.add(r.key);
    if (r.status !== 200) continue;
    let s = r.summary ?? undefined;
    if (!s && r.json) {
      try {
        s = summarizePage(JSON.parse(r.json));
      } catch {
        s = undefined;
      }
      if (s) backfill.push({ key: r.key, summary: s });
    }
    if (s) out.set(r.key, s);
  }
  if (backfill.length)
    await db.batch(
      backfill.map((b) => db.update(edhrecCache).set({ summary: b.summary }).where(and(eq(edhrecCache.key, b.key), isNull(edhrecCache.summary)))) as [never, ...never[]],
    );
  return out;
}

/** EDHREC's typical deck for a commander page key, from the cache only (one small row). */
export async function typicalDeck(db: Db, key: string): Promise<TypicalDeck | undefined> {
  return (await pageSummaries(db, [key])).get(key)?.typical;
}
