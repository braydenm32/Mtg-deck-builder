import { inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { collectionItems, oracleTags } from "@/db/schema";
import type { CardFace } from "@/db/schema";
import { isExtraTurn, isMassLandDenial } from "./bracket";
import { cardRoles, ROLE_LABELS, type Role } from "./roles";
import { getDeck, placements } from "./store";
import type { DeckCardInput } from "./types";

/*
 * Owned stand-ins for missing cards: for each card of a deck you don't own, a card you own with a
 * free copy that does the same job, to play for now ("You don't own Cyclonic Rift. Free in Box 3:
 * Aetherize, mass bounce."). Matched like for like (src/lib/deck/upgrade-pairs.ts pairs upgrades the
 * same way): the job the app reads from the rules text first, then the narrow oracle tags the two
 * share (mass-bounce, sacrifice-outlet...), then the same kind of card at about the same cost. A card
 * whose job can't be told (no job and no narrow tag in common) gets no stand-in rather than a guess.
 *
 * Read when asked (it reads your whole collection, as Find swaps does).
 */

/** A tag with more cards than this says too little to pair two cards on ("triggered-ability"). */
const NARROW = 400;

export type StandInCard = DeckCardInput & { oracleId: string; otags?: readonly string[] | null; taggerRoles?: readonly string[] | null };

export type StandIn = {
  /** The deck row you don't own. */
  missing: { rowId: number; oracleId: string; name: string; board: string; locked: boolean; acquire: "buy" | "proxy" | null };
  /** Your card to play for now. */
  use: { oracleId: string; name: string; place: string };
  /** What they share: "mass bounce", "removal". */
  why: string;
};

const jobsOf = (c: StandInCard): Role[] => {
  const own = cardRoles(c).filter((r) => r !== "land");
  return own.length ? own : ((c.taggerRoles ?? []).filter((r) => r !== "land") as Role[]);
};
const kind = (c: DeckCardInput) => (/\bCreature\b/.test(c.typeLine.split(" // ")[0]) ? "creature" : /\b(Instant|Sorcery)\b/.test(c.typeLine) ? "spell" : "permanent");
const label = (slug: string) => slug.replace(/-/g, " ");

/**
 * Pair each missing card with the free card of yours that best does its job, each of yours once.
 * `sizes`: how many cards each oracle tag has (narrow tags weigh more). Pure.
 */
export function pickStandIns<M extends StandInCard, C extends StandInCard>(missing: readonly M[], candidates: readonly C[], sizes: ReadonlyMap<string, number>): Map<M, { card: C; why: string }> {
  const scored: { m: M; c: C; score: number; why: string }[] = [];
  for (const m of missing) {
    const mJobs = jobsOf(m);
    const mTags = new Set((m.otags ?? []).filter((t) => (sizes.get(t) ?? Infinity) <= NARROW));
    for (const c of candidates) {
      if (c.oracleId === m.oracleId) continue;
      // Never a stronger kind of card than the one it stands in for (the bracket stays where it was).
      if ((c.gameChanger && !m.gameChanger) || (isExtraTurn(c) && !isExtraTurn(m)) || (isMassLandDenial(c) && !isMassLandDenial(m))) continue;
      const cJobs = jobsOf(c);
      const shared = (c.otags ?? []).filter((t) => mTags.has(t)).sort((a, b) => (sizes.get(a) ?? 0) - (sizes.get(b) ?? 0));
      const sameJob = mJobs.length > 0 && cJobs.includes(mJobs[0]);
      const anyJob = mJobs.some((j) => cJobs.includes(j));
      // A card with a job needs a card doing it; one without needs a narrow tag in common.
      if (mJobs.length ? !anyJob : !shared.length) continue;
      const tagScore = shared.reduce((s, t) => s + 1 / Math.log2((sizes.get(t) ?? NARROW) + 2), 0);
      const score =
        (sameJob ? 3 : anyJob ? 1.5 : 0) +
        20 * tagScore +
        (kind(c) === kind(m) ? 0.5 : 0) -
        0.25 * Math.abs((c.cmc ?? 0) - (m.cmc ?? 0)) -
        (c.edhrecRank ? Math.log10(c.edhrecRank) / 10 : 0.5);
      // The job in the app's own words when there is one; the tagger's names ("removal-permanent",
      // "tutor-card") read as jargon, so a tag names the reason only for a card with no counted job.
      const job = sameJob ? mJobs[0] : mJobs.find((j) => cJobs.includes(j));
      const why = job ? ROLE_LABELS[job].toLowerCase() : label(shared[0]);
      scored.push({ m, c, score, why });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name));
  const out = new Map<M, { card: C; why: string }>();
  const used = new Set<string>();
  for (const s of scored) {
    if (out.has(s.m) || used.has(s.c.oracleId)) continue;
    out.set(s.m, { card: s.c, why: s.why });
    used.add(s.c.oracleId);
  }
  return out;
}

const COLUMNS = sql`c.oracle_id AS oracleId, c.name, c.mana_cost AS manaCost, c.cmc, c.type_line AS typeLine, c.oracle_text AS oracleText,
  c.color_identity AS colorIdentity, c.keywords, c.layout, c.game_changer AS gameChanger, c.edhrec_rank AS edhrecRank, c.card_faces AS cardFaces,
  c.otags, c.tagger_roles AS taggerRoles`;

type Raw = Record<string, unknown>;
const toCard = (r: Raw): StandInCard => ({
  oracleId: String(r.oracleId),
  name: String(r.name),
  manaCost: (r.manaCost as string | null) ?? null,
  cmc: Number(r.cmc ?? 0),
  typeLine: String(r.typeLine ?? ""),
  oracleText: String(r.oracleText ?? ""),
  colorIdentity: String(r.colorIdentity ?? ""),
  keywords: r.keywords ? (JSON.parse(String(r.keywords)) as string[]) : [],
  layout: String(r.layout ?? "normal"),
  gameChanger: !!Number(r.gameChanger),
  edhrecRank: r.edhrecRank === null || r.edhrecRank === undefined ? null : Number(r.edhrecRank),
  cardFaces: r.cardFaces ? (JSON.parse(String(r.cardFaces)) as CardFace[]) : null,
  otags: r.otags ? (JSON.parse(String(r.otags)) as string[]) : null,
  taggerRoles: r.taggerRoles ? (JSON.parse(String(r.taggerRoles)) as string[]) : null,
});

/** Stand-ins for a deck's cards you don't own; undefined when there's no such deck. */
export async function deckStandIns(db: Db, deckId: number): Promise<StandIn[] | undefined> {
  const v = await getDeck(db, deckId);
  if (!v) return undefined;
  const missingRows = v.cards.filter((c) => c.board === "main" && c.state === "not-owned" && !/\bLand\b/.test(c.typeLine.split(" // ")[0]));
  if (!missingRows.length) return [];
  const identity = v.deck.colorIdentity;
  const outside = "WUBRG".split("").filter((l) => !identity.includes(l));
  const inDeck = new Set(v.cards.map((c) => c.oracleId));
  // Your cards in the deck's colours that are legal and not lands, with how many copies you have.
  const [mine, missingTags, held] = await Promise.all([
    db.all<Raw & { owned: number }>(sql`SELECT ${COLUMNS}, SUM(ci.quantity) AS owned FROM collection_items ci JOIN cards c ON c.oracle_id = ci.oracle_id
      WHERE c.legal_commander = 'legal' AND c.type_line NOT LIKE '%Land%'
      ${outside.length ? sql`AND ${sql.join(outside.map((l) => sql`instr(c.color_identity, ${l}) = 0`), sql` AND `)}` : sql``}
      GROUP BY c.oracle_id`),
    db.all<Raw>(sql`SELECT ${COLUMNS} FROM cards c WHERE c.oracle_id IN (${sql.join(missingRows.map((r) => sql`${r.oracleId}`), sql`, `)})`),
    placements(db, { excludeDeckId: deckId }),
  ]);
  const free = mine.filter((r) => !inDeck.has(String(r.oracleId)) && Number(r.owned) - (held.byCard.get(String(r.oracleId))?.copies ?? 0) > 0).map(toCard);
  const missing = missingTags.map(toCard);
  const tags = [...new Set(missing.flatMap((m) => m.otags ?? []))];
  const sizes = new Map<string, number>(
    tags.length ? (await db.select({ slug: oracleTags.slug, size: oracleTags.size }).from(oracleTags).where(inArray(oracleTags.slug, tags))).map((t) => [t.slug, t.size]) : [],
  );
  const picked = pickStandIns(missing, free, sizes);
  if (!picked.size) return [];
  // Where a copy of each is: the box or binder with the most copies.
  const stacks = await db
    .select({ oracleId: collectionItems.oracleId, location: collectionItems.location, quantity: collectionItems.quantity })
    .from(collectionItems)
    .where(inArray(collectionItems.oracleId, [...picked.values()].map((p) => p.card.oracleId)));
  const placeOf = (id: string) => stacks.filter((s) => s.oracleId === id).sort((a, b) => b.quantity - a.quantity)[0]?.location ?? "";
  const rowOf = new Map(missingRows.map((r) => [r.oracleId, r]));
  return missing
    .filter((m) => picked.has(m))
    .map((m) => {
      const row = rowOf.get(m.oracleId)!;
      const p = picked.get(m)!;
      return {
        missing: { rowId: row.id, oracleId: row.oracleId, name: row.name, board: row.board, locked: row.locked, acquire: row.acquire },
        use: { oracleId: p.card.oracleId, name: p.card.name, place: placeOf(p.card.oracleId) },
        why: p.why,
      };
    })
    .sort((a, b) => a.missing.name.localeCompare(b.missing.name));
}
