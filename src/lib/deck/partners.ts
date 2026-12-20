import { and, eq, inArray, like, or } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems } from "@/db/schema";
import { normName } from "@/lib/cards/normalize";
import { cardNameRows } from "@/lib/cards/name-cache";
import { matchNames } from "@/lib/cards/name-search";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { pairing, pairProblem } from "./validate";

/*
 * A second commander for New deck: what the first one allows (Partner, Partner with, Friends
 * forever, Choose a Background, a Doctor and Doctor's companion: the rules in validate.ts), and the
 * cards that can go with it, yours first.
 */

export type PartnerKind = "partner" | "background" | "doctor" | "companion" | "none";

export type PartnerOption = { oracleId: string; name: string; colorIdentity: string; imageSmall: string | null; owned: boolean };

export type PartnerOptions = {
  /** What the second commander is: a partner, a Background, a Doctor, a Doctor's companion, or none allowed. */
  kind: PartnerKind;
  /** "Partner with" names one card: its name. */
  named?: string;
  cards: PartnerOption[];
};

/** What pairing reads of a card, and what the form shows. */
const COLUMNS = {
  oracleId: cards.oracleId,
  name: cards.name,
  typeLine: cards.typeLine,
  oracleText: cards.oracleText,
  cardFaces: cards.cardFaces,
  colorIdentity: cards.colorIdentity,
  imageSmall: cards.imageSmall,
  canBeCommander: cards.canBeCommander,
  legalCommander: cards.legalCommander,
  cmc: cards.cmc,
};
type Row = { [K in keyof typeof COLUMNS]: (typeof cards.$inferSelect)[K] };

const asInput = (r: Row) => ({ ...r, oracleText: r.oracleText ?? "", cmc: r.cmc ?? 0, cardFaces: r.cardFaces ?? null });

function kindOf(first: Row): Pick<PartnerOptions, "kind" | "named"> {
  const p = pairing(asInput(first));
  switch (p.kind) {
    case "partner":
    case "partner-variant":
    case "friends-forever":
      return { kind: "partner" };
    case "partner-with":
      return { kind: "partner", named: p.name };
    case "chooses-background":
      return { kind: "background" };
    case "doctors-companion":
      return { kind: "doctor" };
    case "doctor":
      return { kind: "companion" };
    default:
      return { kind: "none" };
  }
}

/** Can `b` be the second commander next to `a`? (A Background is a commander only beside one that chooses it.) */
function goesWith(a: Row, b: Row): boolean {
  if (a.oracleId === b.oracleId || b.legalCommander !== "legal") return false;
  if (!b.canBeCommander && pairing(asInput(b)).kind !== "background") return false;
  return !pairProblem(asInput(a), asInput(b));
}

/** Rules text that can make a card a second commander, to narrow the read of your collection. */
const PAIR_TEXT = ["%Partner%", "%Friends forever%", "%Choose a Background%", "%Background%", "%Doctor%"];

/**
 * The cards that can be the second commander beside `commanderId`: with no `q`, the ones you own
 * (and the card a "Partner with" names, owned or not); with `q`, any card whose name matches.
 * Reads your collection's cards, or the few cards a search names, never the whole card table.
 */
export async function partnerOptions(db: Db, commanderId: string, q?: string, limit = 12): Promise<PartnerOptions | undefined> {
  const [first] = await db.select(COLUMNS).from(cards).where(eq(cards.oracleId, commanderId));
  if (!first) return undefined;
  const { kind, named } = kindOf(first);
  if (kind === "none") return { kind, cards: [] };
  const ownedIds = db.selectDistinct({ id: collectionItems.oracleId }).from(collectionItems);
  const text = or(...PAIR_TEXT.flatMap((p) => [like(cards.oracleText, p), like(cards.typeLine, p)]));

  let rows: Row[];
  if (q?.trim()) {
    // Names from the in-memory card list, then only those cards' rows.
    const hits = matchNames(await cardNameRows(db), q, 60, (c) => c.legalCommander === "legal" && /\bLegendary\b/.test(c.typeLine) && !NON_DECK_LAYOUTS.includes(c.layout));
    rows = hits.length ? await db.select(COLUMNS).from(cards).where(inArray(cards.oracleId, hits.map((h) => h.oracleId))) : [];
    const order = new Map(hits.map((h, i) => [h.oracleId, i]));
    rows.sort((a, b) => (order.get(a.oracleId) ?? 0) - (order.get(b.oracleId) ?? 0));
  } else {
    const [mine, namedRows] = await Promise.all([
      db.select(COLUMNS).from(cards).where(and(inArray(cards.oracleId, ownedIds), text)).orderBy(cards.name),
      named ? db.select(COLUMNS).from(cards).where(and(eq(cards.normName, normName(named)), eq(cards.name, named))) : Promise.resolve([] as Row[]),
    ]);
    rows = [...namedRows, ...mine];
  }
  const fit = rows.filter((r, i) => rows.findIndex((x) => x.oracleId === r.oracleId) === i && goesWith(first, r)).slice(0, q ? limit : 60);
  const owned = new Set(
    fit.length
      ? (await db.selectDistinct({ id: collectionItems.oracleId }).from(collectionItems).where(inArray(collectionItems.oracleId, fit.map((r) => r.oracleId)))).map((r) => r.id)
      : [],
  );
  const out = fit.map((r) => ({ oracleId: r.oracleId, name: r.name, colorIdentity: r.colorIdentity, imageSmall: r.imageSmall, owned: owned.has(r.oracleId) }));
  // Yours first, then the rest in the order found.
  out.sort((a, b) => Number(b.owned) - Number(a.owned));
  return { kind, ...(named ? { named } : {}), cards: out };
}
