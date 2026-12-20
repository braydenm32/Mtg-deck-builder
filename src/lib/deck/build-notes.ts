import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import type { EdhrecCommanderPage } from "@/lib/edhrec/client";
import { prefetchDeckCombos, type FindOptions } from "@/lib/spellbook/client";
import { bracketFourCombo, type Bracket } from "./bracket";
import type { BuildResult, Candidate } from "./build";
import { KNOWN_TWO_CARD_COMBOS, type Combo } from "./combos";
import { landPlanText, planLands, type LandPlan } from "./lands";
import { recommendedLands } from "./stats";
import type { BuildNote } from "./status";
import type { DeckEntry } from "./types";

/*
 * What a rebuild checks and keeps beside the builder itself (src/lib/deck/store.ts rebuildDeck): the
 * two-card combos it must avoid, the land count, the notes it leaves on the deck, and the combo
 * check Commander Spellbook does after the build is saved.
 */

/**
 * Two-card combos a build for Bracket 3 or lower must not complete, as name pairs: the built-in list,
 * EDHREC's popular two-card combos for the commander, and the deck's last Commander Spellbook answer
 * (`cached`, combos complete or one card away from its last list; read from the cache only).
 */
export function comboPairs(cached: readonly Combo[], edhrec?: Pick<EdhrecCommanderPage, "twoCardCombos">): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  const add = (pair: readonly string[]) => {
    const key = [...pair].map((n) => n.toLowerCase()).sort().join("|");
    if (pair.length !== 2 || seen.has(key)) return;
    seen.add(key);
    out.push([...pair]);
  };
  for (const c of [...KNOWN_TWO_CARD_COMBOS, ...cached]) if (bracketFourCombo(c)) add(c.cards);
  for (const pair of edhrec?.twoCardCombos ?? []) add(pair);
  return out;
}

/** Karsten's land count for a built list: its average mana value and its cheap ramp and draw. */
export function curveLands(result: Pick<BuildResult, "cards">, pool: readonly Candidate[]): number {
  const byId = new Map(pool.map((c) => [c.oracleId, c]));
  let n = 0;
  let mv = 0;
  let cheap = 0;
  for (const b of result.cards) {
    const c = byId.get(b.oracleId);
    if (!c || b.role === "land") continue;
    n += b.quantity;
    mv += c.cmc * b.quantity;
    if (c.cmc <= 2 && (c.roles.includes("ramp") || c.roles.includes("draw"))) cheap += b.quantity;
  }
  return recommendedLands(n ? mv / n : 3, cheap);
}

/** The land count for a rebuild, from the first build's curve and ramp and EDHREC's typical count. */
export function landPlanFor(result: Pick<BuildResult, "cards" | "counts">, pool: readonly Candidate[], edhrec: Pick<EdhrecCommanderPage, "lands"> | undefined, rampTarget: number): LandPlan {
  return planLands(curveLands(result, pool), { typical: edhrec?.lands, ramp: result.counts.roles.ramp ?? 0, rampTarget });
}

/** The notes a build leaves on its deck (settings.lastBuild). */
export function buildNote(result: Pick<BuildResult, "warnings" | "filler" | "counts">, opts: { at: string; plan?: LandPlan; commander: string; edhrec?: Pick<EdhrecCommanderPage, "bracketPage"> }): BuildNote {
  return {
    at: opts.at,
    warnings: result.warnings,
    filler: result.filler,
    ...(opts.plan ? { lands: landPlanText({ ...opts.plan, lands: result.counts.lands }, opts.commander, result.counts.roles.ramp ?? 0) } : {}),
    ...(opts.plan?.typical ? { typicalLands: opts.plan.typical } : {}),
    ramp: result.counts.roles.ramp ?? 0,
    ...(opts.edhrec?.bracketPage ? { edhrec: opts.edhrec.bracketPage } : {}),
  };
}

/**
 * After a build is saved: ask Commander Spellbook about the new list in the background (so the
 * Overview finds the answer waiting), and when it finds a two-card combo the target bracket doesn't
 * allow, add it to the build's notes. The answer is then cached, so the next rebuild leaves it out.
 * Only touches the notes of the same build (`at`), so a newer build's notes are never overwritten.
 */
export function checkCombosAfterBuild(
  db: Db,
  deckId: number,
  target: Bracket,
  at: string,
  entries: () => Promise<readonly DeckEntry[] | undefined>,
  opts: Pick<FindOptions, "fetchImpl" | "retryDelayMs" | "background"> = {},
) {
  return prefetchDeckCombos(db, deckId, entries, {
    ...opts,
    onAnswer: async (found) => {
      if (target > 3) return;
      const hits = found.combos.filter(bracketFourCombo).map((c) => c.cards.join(" + "));
      if (!hits.length) return;
      await db.run(sql`UPDATE decks SET settings = json_set(settings, '$.lastBuild.found', json(${JSON.stringify(hits)}))
        WHERE id = ${deckId} AND json_extract(settings, '$.lastBuild.at') = ${at}`);
    },
  });
}
