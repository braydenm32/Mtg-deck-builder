import { DEFAULT_TARGETS, type Targets } from "./build";
import { cardRoles, type Role } from "./roles";
import type { DeckCardInput } from "./types";

/*
 * Which deck card a suggestion (Upgrades: a card to buy, or one in your other decks) would replace,
 * like for like: the weakest card doing the same job, else the weakest card with no counted job, else
 * the weakest card of a job the deck has more of than it aims for. A swap never takes the deck's
 * ramp, card draw, removal or board wipes below what it aims for (or lower still when it's short).
 *
 * Pure, and worked out from the deck as it is now (the device draws Upgrades too), so it follows the
 * cards you've added and cut since the last rebuild.
 */

/** The jobs the deck's checklist counts against a target (lands are the mana base's question). */
export const COUNTED: readonly (keyof Omit<Targets, "lands">)[] = ["ramp", "draw", "removal", "wipe"];
type Counted = (typeof COUNTED)[number];

/** How a job reads after "same job: " or "you have 12 …". */
const JOB: Record<Counted, string> = { ramp: "ramp", draw: "card draw", removal: "removal", wipe: "board wipes" };

/** What pairing reads of a deck row (a DeckRow has all of it). */
export type PairRow = DeckCardInput & {
  id: number;
  oracleId: string;
  board: string;
  locked: boolean;
  score: number | null;
  quantity: number;
  acquire: "buy" | "proxy" | null;
  basic?: boolean;
};

export type UpgradePair = {
  /** The deck card it would replace (its row: enough to take it out and put it back). */
  out: { id: number; oracleId: string; name: string; board: string; locked: boolean; acquire: "buy" | "proxy" | null };
  /** Why that card: "same job: removal", "your weakest pick", "you have 12 ramp, aim for 10". */
  why: string;
};

const isLandRow = (r: PairRow) => r.basic || /\bLand\b/.test(r.typeLine.split(" // ")[0]);

/** The counted jobs a card does (ramp, card draw, removal, board wipes), as the checklist counts it. */
export function jobs(card: DeckCardInput): Set<Counted> {
  const roles = cardRoles(card) as Role[];
  return new Set(COUNTED.filter((c) => roles.includes(c)));
}

/** How many of each counted job a deck's main rows do. */
export function jobCounts(rows: readonly (DeckCardInput & { board: string; quantity: number })[]): Record<Counted, number> {
  const count = Object.fromEntries(COUNTED.map((c) => [c, 0])) as Record<Counted, number>;
  for (const r of rows) if (r.board === "main") for (const c of jobs(r)) count[c] += r.quantity;
  return count;
}

/**
 * Whether swapping a card doing `outJobs` (`quantity` copies) for one doing `inJobs` keeps every
 * counted job at what the deck aims for, or (when it's already short) no lower than now.
 */
export function keepsJobs(count: Record<Counted, number>, aim: Targets, outJobs: Set<Counted>, inJobs: Set<Counted>, quantity = 1): boolean {
  return COUNTED.every((c) => count[c] - (outJobs.has(c) ? quantity : 0) + (inJobs.has(c) ? 1 : 0) >= Math.min(count[c], aim[c]));
}

/**
 * Pair each suggestion (rows on the "upgrade" or "wanted" boards, best first) with a card of the
 * main deck it would replace. Only builder picks you haven't locked are offered up, each once, and
 * only when the suggestion scored higher. Suggestions with no fair pair are left out of the map.
 * Keyed by the suggestion's row id.
 */
export function pairUpgrades(rows: readonly PairRow[], targets: Partial<Targets> = {}): Map<number, UpgradePair> {
  const aim = { ...DEFAULT_TARGETS, ...targets };
  const main = rows.filter((r) => r.board === "main");
  const count = jobCounts(main);
  const jobsOf = new Map(main.map((r) => [r.id, jobs(r)]));
  const outs = main
    .filter((r) => !r.locked && r.score !== null && !isLandRow(r))
    .sort((a, b) => (a.score ?? 0) - (b.score ?? 0) || a.name.localeCompare(b.name));
  const suggestions = rows
    .filter((r) => r.board === "upgrade" || r.board === "wanted")
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.name.localeCompare(b.name));

  const used = new Set<number>();
  const pairs = new Map<number, UpgradePair>();
  for (const s of suggestions) {
    if (isLandRow(s)) continue;
    const sJobs = jobs(s);
    const primary = COUNTED.find((c) => sJobs.has(c));
    // A swap may not take a job below what the deck aims for (nor lower when it's already short).
    const fair = (o: PairRow) => keepsJobs(count, aim, jobsOf.get(o.id)!, sJobs, o.quantity);
    const open = outs.filter((o) => !used.has(o.id) && (o.score ?? 0) < (s.score ?? 0) && fair(o));
    const same = primary ? open.find((o) => jobsOf.get(o.id)!.has(primary)) : undefined;
    const plain = open.find((o) => jobsOf.get(o.id)!.size === 0);
    const out = same ?? plain ?? open[0];
    if (!out) continue;
    const oJobs = jobsOf.get(out.id)!;
    let why: string;
    if (same) why = `same job: ${JOB[primary!]}`;
    else if (out === plain) why = "your weakest pick";
    else {
      // From a job the deck has more of than it aims for.
      const spare = COUNTED.find((c) => oJobs.has(c) && !sJobs.has(c))!;
      why = `you have ${count[spare]} ${JOB[spare]}, aim for ${aim[spare]}`;
    }
    used.add(out.id);
    for (const c of COUNTED) count[c] += (sJobs.has(c) ? 1 : 0) - (oJobs.has(c) ? out.quantity : 0);
    pairs.set(s.id, { out: { id: out.id, oracleId: out.oracleId, name: out.name, board: out.board, locked: out.locked, acquire: out.acquire }, why });
  }
  return pairs;
}

/** A suggestion's reason without the "Would replace …" older rebuilds wrote at its end (pairUpgrades says it now). */
export const withoutReplace = (reason: string) => reason.replace(/(?:^| · )Would replace .*$/, "");
