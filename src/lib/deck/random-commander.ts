import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { decks } from "@/db/schema";
import type { CardFace } from "@/db/schema";
import { ownedFrom, pivot } from "@/lib/pick";
import type { CommanderSuggestion } from "./suggest";

/*
 * "Surprise me" on Find a commander: one of the commanders you own, at random, leaning towards
 * the ones with no deck yet. A handful of your commanders are looked up (src/lib/pick.ts: a few
 * rows each, never the whole collection) and one of those is dealt.
 */

/** Commanders looked up for one deal: enough that the ones with a deck already can be passed over. */
const LOOKED_UP = 6;

type Row = {
  oracle_id: string;
  name: string;
  color_identity: string;
  image_small: string | null;
  image_normal: string | null;
  mana_cost: string | null;
  type_line: string;
  oracle_text: string;
  card_faces: string | null;
};

const COLUMNS = sql`ci.oracle_id, c.name, c.color_identity, c.image_small, c.image_normal, c.mana_cost, c.type_line, c.oracle_text, c.card_faces`;
const CAN_COMMAND = sql`c.can_be_commander = 1 AND c.legal_commander = 'legal'`;

function faces(raw: string | null): CommanderSuggestion["faces"] {
  if (!raw) return null;
  try {
    const list = JSON.parse(raw) as CardFace[];
    return list.length ? list.map((f) => ({ name: f.name, manaCost: f.manaCost, typeLine: f.typeLine, oracleText: f.oracleText, imageNormal: f.imageNormal })) : null;
  } catch {
    return null;
  }
}

/**
 * One of your commanders, or null when you own none. `not` is the one just shown (Another never
 * deals it twice running when there's a choice); `rand` is Math.random unless a test holds the dice.
 */
export async function randomCommander(db: Db, opts: { not?: string; rand?: () => number } = {}): Promise<CommanderSuggestion | null> {
  const rand = opts.rand ?? Math.random;
  const [rows, built] = await Promise.all([
    ownedFrom<Row>(
      db,
      Array.from({ length: LOOKED_UP }, () => pivot(rand)),
      COLUMNS,
      CAN_COMMAND,
    ),
    db.select({ a: decks.commanderOracleId, b: decks.partnerOracleId }).from(decks),
  ]);
  const found = [...new Map(rows.map((r) => [r.oracle_id, r])).values()];
  if (!found.length) return null;
  const hasDeck = new Set(built.flatMap((d) => [d.a, d.b]));
  const fresh = found.filter((r) => r.oracle_id !== opts.not);
  const unbuilt = fresh.filter((r) => !hasDeck.has(r.oracle_id));
  const pool = unbuilt.length ? unbuilt : fresh.length ? fresh : found;
  const r = pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
  return {
    oracleId: r.oracle_id,
    name: r.name,
    colorIdentity: r.color_identity,
    imageSmall: r.image_small,
    imageNormal: r.image_normal,
    manaCost: r.mana_cost,
    typeLine: r.type_line,
    oracleText: r.oracle_text,
    faces: faces(r.card_faces),
    owned: true,
    fitting: 0,
    edhrecDecks: 0,
    selfFit: 0,
    score: 0,
    reason: hasDeck.has(r.oracle_id) ? "One of yours. You have a deck with it already." : "One of yours, with no deck yet.",
  };
}
