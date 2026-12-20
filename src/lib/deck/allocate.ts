import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, deckCards, decks } from "@/db/schema";
import { DEFAULT_TARGETS, isBasicLand, type Targets } from "./build";
import type { BuildSettings } from "./status";
import { CLAIMING, forgetCuts, ownership, placeCopies, rebuildDeck } from "./store";

/** Below this price (USD, cheapest printing) we suggest getting another copy instead of choosing. */
export const CHEAP_COPY_USD = 2;

/**
 * Copies held as a commander by claiming decks. A commander's copy never moves to another deck, so
 * shared-card decisions only split the copies left over.
 */
async function commanderHolds(db: Db, oracleIds: string[]) {
  const rows = await db
    .select({ oracleId: deckCards.oracleId, quantity: deckCards.quantity })
    .from(deckCards)
    .innerJoin(decks, eq(decks.id, deckCards.deckId))
    .where(
      and(
        eq(deckCards.board, "commander"),
        inArray(decks.status, CLAIMING),
        isNotNull(deckCards.collectionItemId),
        inArray(deckCards.oracleId, oracleIds.length ? oracleIds : ["-"]),
      ),
    );
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.oracleId, (m.get(r.oracleId) ?? 0) + r.quantity);
  return m;
}

export type SharedCard = {
  oracleId: string;
  name: string;
  imageSmall: string | null;
  priceUsd: number | null;
  /** Copies you own, proxies included. */
  copies: number;
  decks: {
    deckId: number;
    deckName: string;
    deckStatus: string;
    /** This deck has one of your copies right now. */
    holds: boolean;
    synergy: number | null;
    score: number | null;
    recommended: boolean;
    /**
     * How much the deck would miss the card: what it's worth there over the weakest card the builder
     * picked for that deck (what a rebuild falls back on), more when it does a job the deck is short of
     * without it, and a little more for a Built deck already holding the copy.
     */
    miss: number;
    /** Plain words for that: "one of 8 removal, aim for 8", "easy to replace". */
    note: string;
  }[];
  /** Why the recommended deck(s) should get it. */
  reason: string;
  /** Cheap enough that a second copy is the easy answer. */
  getAnother: boolean;
  /**
   * Nothing to decide: every copy sits in a recommended deck, or in a deck you gave it to yourself
   * (a locked row, from "Give to …"), even against the recommendation.
   */
  settled: boolean;
};

const holds = (r: { board: string; itemId: number | null }) => r.board === "main" && r.itemId !== null;

/** The recommended decks hold the copies, or every copy is in a deck you chose (a locked row). */
function settled<T extends { board: string; itemId: number | null; locked: boolean }>(best: T[], list: T[], copies: number): boolean {
  if (best.every(holds)) return true;
  const holders = list.filter(holds);
  return holders.length >= copies && holders.every((h) => h.locked || best.includes(h));
}

const pct = (n: number | null) => (n === null ? "no EDHREC data" : `${n >= 0 ? "+" : ""}${Math.round(n * 100)}% synergy`);

/** The jobs a deck counts against a target, and how they read. */
const JOBS: Record<string, { key: keyof Targets; word: string }> = {
  ramp: { key: "ramp", word: "ramp" },
  draw: { key: "draw", word: "card draw" },
  removal: { key: "removal", word: "removal" },
  wipe: { key: "wipe", word: "board wipes" },
};

type Shape = { count: Record<string, number>; aim: Targets; picks: { oracleId: string; score: number }[] };
type DeckRowLite = { deckId: number; board: string; role: string; score: number | null; locked: boolean; addedBy: string; oracleId: string; quantity: number };

/**
 * For each claiming deck: its main deck's count of each job (by each card's main role), what it aims
 * for, and the weakest builder pick's score other than a given card (the card a rebuild would lean on).
 */
function deckShapes(rows: readonly DeckRowLite[], settings: ReadonlyMap<number, unknown>) {
  const shapes = new Map<number, Shape>();
  for (const r of rows) {
    if (r.board !== "main") continue;
    const shape = shapes.get(r.deckId) ?? { count: {}, aim: { ...DEFAULT_TARGETS, ...(settings.get(r.deckId) as BuildSettings | null)?.targets }, picks: [] };
    shape.count[r.role] = (shape.count[r.role] ?? 0) + r.quantity;
    if (!r.locked && r.addedBy === "builder" && r.role !== "land" && r.score !== null) shape.picks.push({ oracleId: r.oracleId, score: r.score });
    shapes.set(r.deckId, shape);
  }
  for (const s of shapes.values()) s.picks.sort((a, b) => a.score - b.score);
  return shapes;
}

/** How much one deck would miss a card (see SharedCard's `miss`), and why in a few words. */
function missOf(r: DeckRowLite & { synergy: number | null; deckStatus: string; itemId: number | null }, shape: Shape | undefined) {
  const worth = r.score ?? 2.5 * (r.synergy ?? -0.5);
  // A land's stand-in is a basic (score 0); a spell's, the weakest spell the builder picked.
  const floor = r.role === "land" ? 0 : (shape?.picks.find((p) => p.oracleId !== r.oracleId)?.score ?? 0);
  const job = JOBS[r.role];
  // In the deck now, it counts toward its job; wanted, the deck is already without it.
  const have = job ? (shape?.count[r.role] ?? 0) : 0;
  const without = r.board === "main" ? have - r.quantity : have;
  const short = !!job && shape !== undefined && without < shape.aim[job.key];
  const sleeved = r.deckStatus === "built" && holds(r);
  const miss = Math.round((worth - floor + (short ? 1 : 0) + (sleeved ? 0.5 : 0)) * 100) / 100;
  const note = short
    ? `${r.board === "main" ? `one of ${have}` : `has ${have}`} ${job.word}, aim for ${shape!.aim[job.key]}`
    : sleeved
      ? "sleeved up with it"
      : worth - floor < 0.5
        ? "easy to replace"
        : "hard to replace";
  return { miss, note };
}

/**
 * Cards that more active decks want than you have copies of. For each, recommend the deck(s) where
 * the card matters most: highest EDHREC synergy with that commander, then the builder's score.
 */
export async function sharedCards(db: Db): Promise<SharedCard[]> {
  const rows = await db
    .select({
      oracleId: deckCards.oracleId,
      deckId: decks.id,
      deckName: decks.name,
      deckStatus: decks.status,
      board: deckCards.board,
      itemId: deckCards.collectionItemId,
      locked: deckCards.locked,
      synergy: deckCards.synergy,
      score: deckCards.score,
      role: deckCards.role,
      addedBy: deckCards.addedBy,
      quantity: deckCards.quantity,
      settings: decks.settings,
      name: cards.name,
      imageSmall: cards.imageSmall,
      priceUsd: cards.priceUsd,
    })
    .from(deckCards)
    .innerJoin(decks, eq(decks.id, deckCards.deckId))
    .innerJoin(cards, eq(cards.oracleId, deckCards.oracleId))
    .where(and(inArray(decks.status, CLAIMING), inArray(deckCards.board, ["main", "wanted"])));
  const shapes = deckShapes(rows, new Map(rows.map((r) => [r.deckId, r.settings])));
  const byCard = new Map<string, typeof rows>();
  for (const r of rows) {
    if (isBasicLand(r.name)) continue;
    const list = byCard.get(r.oracleId) ?? [];
    if (!list.some((x) => x.deckId === r.deckId)) list.push(r);
    byCard.set(r.oracleId, list);
  }
  const [own, asCommander] = await Promise.all([ownership(db, [...byCard.keys()]), commanderHolds(db, [...byCard.keys()])]);
  const out: SharedCard[] = [];
  for (const [oracleId, list] of byCard) {
    const copies = Math.max(0, (own.get(oracleId)?.owned ?? 0) - (asCommander.get(oracleId) ?? 0));
    if (copies === 0 || list.length <= copies) continue;
    // The deck that would miss it most first (not synergy alone: a card another of your cards can
    // stand in for is easy to give up), then synergy, then the builder's score.
    const scored = list.map((r) => ({ r, ...missOf(r, shapes.get(r.deckId)) }));
    scored.sort((a, b) => b.miss - a.miss || (b.r.synergy ?? -2) - (a.r.synergy ?? -2) || (b.r.score ?? 0) - (a.r.score ?? 0));
    const ranked = scored.map((x) => x.r);
    const info = new Map(scored.map((x) => [x.r, x]));
    const best = ranked.slice(0, copies);
    const rest = ranked.slice(copies);
    const first = list[0];
    const why = (r: (typeof list)[number]) => `${info.get(r)!.note}, ${pct(r.synergy)}`;
    const reason =
      best.length === 1
        ? `${best[0].deckName} would miss it most (${why(best[0])}), vs ${rest.map((r) => `${r.deckName} (${why(r)})`).join(", ")}`
        : `Best kept in: ${best.map((b) => `${b.deckName} (${why(b)})`).join(", ")}`;
    out.push({
      oracleId,
      name: first.name,
      imageSmall: first.imageSmall,
      priceUsd: first.priceUsd,
      copies,
      decks: ranked.map((r) => ({
        deckId: r.deckId,
        deckName: r.deckName,
        deckStatus: r.deckStatus,
        holds: holds(r),
        synergy: r.synergy,
        score: r.score,
        recommended: best.includes(r),
        miss: info.get(r)!.miss,
        note: info.get(r)!.note,
      })),
      reason,
      getAnother: first.priceUsd !== null && first.priceUsd < CHEAP_COPY_USD,
      settled: settled(best, list, copies),
    });
  }
  // Biggest gaps first (one deck would miss it far more than another): those are the decisions that matter most.
  const gap = (c: SharedCard) => c.decks[0].miss - c.decks[c.decks.length - 1].miss;
  return out.sort((a, b) => Number(a.settled) - Number(b.settled) || gap(b) - gap(a) || a.name.localeCompare(b.name));
}

/**
 * Give a shared card to one deck: it's locked into that deck, the other decks that held a copy
 * mark it as wanted, and decks still being built are rebuilt to fill the gap.
 */
export async function moveCardToDeck(db: Db, oracleId: string, targetDeckId: number) {
  const copies = Math.max(0, ((await ownership(db, [oracleId])).get(oracleId)?.owned ?? 0) - ((await commanderHolds(db, [oracleId])).get(oracleId) ?? 0));
  const rows = await db
    .select({ dc: deckCards, status: decks.status })
    .from(deckCards)
    .innerJoin(decks, eq(decks.id, deckCards.deckId))
    .where(and(eq(deckCards.oracleId, oracleId), inArray(deckCards.board, ["main", "wanted"]), inArray(decks.status, CLAIMING)));
  const target = rows.find((r) => r.dc.deckId === targetDeckId);
  const touched = new Set<number>([targetDeckId]);

  await db.transaction(async (tx) => {
    if (target) {
      await tx.update(deckCards).set({ board: "main", locked: true, acquire: null }).where(eq(deckCards.id, target.dc.id));
    } else {
      await tx.insert(deckCards).values({ deckId: targetDeckId, oracleId, board: "main", locked: true, addedBy: "user", reason: "Moved here from shared cards" });
    }
    // Free up enough copies: release them from the other decks holding one, weakest fit first.
    const holders = rows
      .filter((r) => r.dc.deckId !== targetDeckId && r.dc.board === "main" && r.dc.collectionItemId !== null)
      .sort((a, b) => (a.dc.synergy ?? -2) - (b.dc.synergy ?? -2));
    let excess = holders.length + 1 - copies;
    for (const h of holders) {
      if (excess <= 0) break;
      await tx.update(deckCards).set({ board: "wanted", locked: false, collectionItemId: null }).where(eq(deckCards.id, h.dc.id));
      touched.add(h.dc.deckId);
      excess -= 1;
    }
    await tx.update(deckCards).set({ collectionItemId: null }).where(eq(deckCards.id, target?.dc.id ?? -1));
  });

  await forgetCuts(db, targetDeckId, [oracleId]);
  for (const id of touched) if (id !== targetDeckId) await placeCopies(db, id);
  await placeCopies(db, targetDeckId);
  const statuses = await db.select({ id: decks.id, status: decks.status }).from(decks).where(inArray(decks.id, [...touched]));
  // Rebuild decks still in progress so they refill (or trim) around the move. Built decks keep their list.
  for (const d of statuses) if (d.status === "building") await rebuildDeck(db, d.id);
  return { rebuilt: statuses.filter((d) => d.status === "building").map((d) => d.id) };
}

/** Count of shared cards, for the nav badge and deck list. */
export async function sharedCount(db: Db): Promise<number> {
  return (await sharedCards(db)).length;
}
