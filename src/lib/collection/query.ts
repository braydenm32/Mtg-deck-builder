import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db/client";
import { colourName } from "@/lib/cards/colours";
import { normName } from "@/lib/cards/normalize";
import { hasSyntax, parseSearch } from "./search-syntax";

/**
 * Collection browsing. Filters come straight from URL search params so every view is linkable
 * and Back returns to the same view.
 */
export type CollectionFilters = {
  q?: string;
  /** Colour identity letters, e.g. "BG". With `ciMode` "within", shows cards playable in a deck of these colours. */
  ci?: string;
  ciMode?: "within" | "exact" | "includes";
  type?: string;
  rarity?: string;
  set?: string;
  commander?: boolean;
  /** One box or binder ("location"). */
  loc?: string;
  /** Only copies that need a home: no location, and not a proxy (the same rule as Today's count). */
  nohome?: boolean;
  /** Only the copies one import brought in or changed ("what just came in"). */
  batch?: number;
  /** Only the copies scanned (or changed) since this time, ISO: one scan session's cards. */
  scanned?: string;
  sort?: "name" | "cmc" | "price" | "edhrec" | "added" | "quantity";
  dir?: "asc" | "desc";
  /** Pictures instead of rows. */
  view?: "grid";
  /** Show the cards in sections: by colour identity, main type, rarity or set (the newest you own). */
  group?: CollectionGroup;
  page?: number;
  pageSize?: number;
};

export const TYPES = ["creature", "instant", "sorcery", "artifact", "enchantment", "planeswalker", "land", "battle"] as const;
export const RARITIES = ["common", "uncommon", "rare", "mythic", "special", "bonus"] as const;
export const GROUPS = ["colour", "type", "rarity", "set"] as const;
export type CollectionGroup = (typeof GROUPS)[number];

/** Each group's key for a card, as SQL over the grouped rows; it sorts the sections in order. */
const GROUP_KEY: Record<CollectionGroup, SQL> = {
  // Mono-coloured first (in WUBRG order), then by how many colours, colourless last.
  colour: sql`printf('%d|%d|%s', CASE WHEN c.color_identity = '' THEN 9 ELSE length(c.color_identity) END, CASE WHEN length(c.color_identity) = 1 THEN instr('WUBRG', c.color_identity) ELSE 0 END, c.color_identity)`,
  type: sql`CASE
    WHEN c.type_line LIKE '%Creature%' THEN '1|Creatures'
    WHEN c.type_line LIKE '%Land%' THEN '8|Lands'
    WHEN c.type_line LIKE '%Planeswalker%' THEN '2|Planeswalkers'
    WHEN c.type_line LIKE '%Battle%' THEN '3|Battles'
    WHEN c.type_line LIKE '%Instant%' THEN '4|Instants'
    WHEN c.type_line LIKE '%Sorcery%' THEN '5|Sorceries'
    WHEN c.type_line LIKE '%Artifact%' THEN '6|Artifacts'
    WHEN c.type_line LIKE '%Enchantment%' THEN '7|Enchantments'
    ELSE '9|Other' END`,
  // The rarest copy you own.
  rarity: sql`MIN(CASE p.rarity WHEN 'mythic' THEN '1|Mythic' WHEN 'rare' THEN '2|Rare' WHEN 'uncommon' THEN '3|Uncommon' WHEN 'common' THEN '4|Common' ELSE '5|Special' END)`,
  // The newest set you own a copy from (sorted newest first by flipping the date).
  set: sql`MAX(COALESCE(p.released_at, '0000') || '|' || p.set_name)`,
};

const SORTS = ["name", "cmc", "price", "edhrec", "added", "quantity"] as const;

const positiveInt = (v: string | undefined) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const isoTime = (v: string | undefined) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);

export function parseFilters(params: Record<string, string | string[] | undefined>): CollectionFilters {
  const one = (k: string) => {
    const v = params[k];
    return (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
  };
  const sort = one("sort");
  const ciMode = one("ciMode");
  const page = Number.parseInt(one("page") ?? "1", 10);
  return {
    q: one("q"),
    ci: one("ci")?.toUpperCase().replace(/[^WUBRGC]/g, ""),
    ciMode: ciMode === "exact" || ciMode === "includes" ? ciMode : "within",
    type: one("type")?.toLowerCase(),
    rarity: one("rarity")?.toLowerCase(),
    set: one("set")?.toLowerCase(),
    commander: one("commander") === "1",
    loc: one("loc"),
    nohome: one("nohome") === "1",
    batch: positiveInt(one("batch")),
    scanned: isoTime(one("scanned")),
    sort: (SORTS as readonly string[]).includes(sort ?? "") ? (sort as CollectionFilters["sort"]) : "name",
    dir: one("dir") === "desc" ? "desc" : one("dir") === "asc" ? "asc" : undefined,
    view: one("view") === "grid" ? "grid" : undefined,
    group: (GROUPS as readonly string[]).includes(one("group") ?? "") ? (one("group") as CollectionGroup) : undefined,
    page: Number.isFinite(page) && page > 0 ? page : 1,
  };
}

/**
 * USD price of one owned copy: Scryfall's market price for that printing in its finish.
 * When the printing was only guessed from a name, use the card's cheapest printing instead,
 * so a guess can't inflate the collection's value.
 */
export const STACK_PRICE = sql`CASE
  WHEN ci.printing_confidence = 'guessed' THEN c.price_usd
  WHEN ci.finish = 'foil' THEN COALESCE(p.price_usd_foil, p.price_usd)
  WHEN ci.finish = 'etched' THEN COALESCE(p.price_usd_etched, p.price_usd_foil, p.price_usd)
  ELSE COALESCE(p.price_usd, p.price_usd_foil) END`;

function where(f: CollectionFilters): SQL {
  const parts: SQL[] = [sql`1 = 1`];
  if (f.q && hasSyntax(f.q)) parts.push(...parseSearch(f.q, STACK_PRICE).parts);
  else if (f.q) {
    const n = normName(f.q);
    if (n) parts.push(sql`(c.norm_name LIKE ${"%" + n + "%"} OR c.oracle_text LIKE ${"%" + f.q + "%"} OR c.type_line LIKE ${"%" + f.q + "%"})`);
  }
  if (f.ci !== undefined && f.ci !== "") {
    const letters = f.ci.replace("C", "");
    const all = ["W", "U", "B", "R", "G"];
    if (f.ciMode === "exact") parts.push(sql`c.color_identity = ${letters}`);
    else if (f.ciMode === "includes") for (const l of letters) parts.push(sql`instr(c.color_identity, ${l}) > 0`);
    else for (const l of all.filter((x) => !letters.includes(x))) parts.push(sql`instr(c.color_identity, ${l}) = 0`);
  }
  if (f.type && (TYPES as readonly string[]).includes(f.type)) parts.push(sql`lower(c.type_line) LIKE ${"%" + f.type + "%"}`);
  if (f.rarity) parts.push(sql`p.rarity = ${f.rarity}`);
  if (f.set) parts.push(sql`p.set_code = ${f.set}`);
  if (f.commander) parts.push(sql`c.can_be_commander = 1`);
  if (f.loc) parts.push(sql`ci.location = ${f.loc}`);
  if (f.nohome) parts.push(sql`ci.location = '' AND NOT ci.proxy`);
  // An import marks every stack it makes or adds to with its batch (src/lib/collection/service.ts).
  if (f.batch) parts.push(sql`ci.batch_id = ${f.batch}`);
  // A scan session: the scanner's stacks written since it began that a copy of was added to since
  // (a scan that adds to a stack you already had counts; one only moved, tagged or counted doesn't).
  // The activity log has the adds (a scanner add's detail is "Scanner", sourceLabel in service.ts),
  // read by its time index: a session's few rows.
  if (f.scanned)
    parts.push(
      sql`ci.source = 'scanner' AND ci.updated_at >= ${f.scanned} AND EXISTS (SELECT 1 FROM collection_events e WHERE e.at >= ${f.scanned} AND e.kind = 'add' AND e.detail = 'Scanner' AND e.printing_id = ci.printing_id)`,
    );
  return sql.join(parts, sql` AND `);
}

/**
 * The stacks behind a view of the collection: every stack the filters match, optionally only those
 * of some cards. "Select all" and the bulk actions use it, so they act on exactly what the page shows.
 */
export async function matchingStackIds(db: Db, f: CollectionFilters, oracleIds?: string[]): Promise<number[]> {
  const only = oracleIds ? sql` AND ci.oracle_id IN (${sql.join(oracleIds.map((o) => sql`${o}`), sql`, `)})` : sql``;
  if (oracleIds && !oracleIds.length) return [];
  const rows = await db.all<{ id: number }>(sql`
    SELECT ci.id FROM collection_items ci
    JOIN cards c ON c.oracle_id = ci.oracle_id
    JOIN printings p ON p.id = ci.printing_id
    WHERE ${where(f)}${only}`);
  return rows.map((r) => Number(r.id));
}

function orderBy(f: CollectionFilters): SQL {
  const desc = f.dir === "desc";
  const d = (defaultDesc: boolean) => sql.raw((f.dir ? desc : defaultDesc) ? "DESC" : "ASC");
  switch (f.sort) {
    case "cmc":
      return sql`c.cmc ${d(false)}, c.name`;
    case "price":
      return sql`value IS NULL, value ${d(true)}, c.name`;
    case "edhrec":
      return sql`c.edhrec_rank IS NULL, c.edhrec_rank ${d(false)}, c.name`;
    case "added":
      return sql`added_at ${d(true)}, c.name`;
    case "quantity":
      return sql`quantity ${d(true)}, c.name`;
    default:
      return sql`c.name ${d(false)}`;
  }
}

/** A section heading from a group key: "2|BG" → "Golgari", "2|Rare" → "Rare", "2024-08-02|Bloomburrow" → "Bloomburrow". */
export function groupLabel(group: CollectionGroup, key: string): string {
  const rest = key.slice(key.lastIndexOf("|") + 1);
  if (group !== "colour") return rest;
  return rest.length === 4 ? `Four-colour (${rest})` : colourName(rest);
}

export type CollectionCard = {
  oracleId: string;
  name: string;
  typeLine: string;
  manaCost: string | null;
  cmc: number;
  colorIdentity: string;
  edhrecRank: number | null;
  canBeCommander: boolean;
  legalCommander: string;
  quantity: number;
  stacks: number;
  foils: number;
  proxies: number;
  /** Copies whose exact printing we guessed from the name. */
  guessed: number;
  image: string | null;
  imageSmall: string | null;
  value: number | null;
  addedAt: string;
  /** The section the card sits in, when the view is grouped. */
  group?: string;
};

export async function queryCollection(db: Db, f: CollectionFilters, opts: { totals?: (db: Db, f: CollectionFilters) => Promise<CollectionTotals> } = {}) {
  const pageSize = f.pageSize ?? 48;
  const page = f.page ?? 1;
  const w = where(f);
  // The page of cards and the totals for the whole view, together: one whole-collection pass for
  // the totals (the page's line and its page count), asked alongside the rows.
  const [rows, summary] = await Promise.all([
    db.all<Record<string, unknown>>(sql`
    SELECT c.oracle_id, c.name, c.type_line, c.mana_cost, c.cmc, c.color_identity, c.edhrec_rank,
           c.can_be_commander, c.legal_commander,
           SUM(ci.quantity) AS quantity,
           COUNT(*) AS stacks,
           SUM(CASE WHEN ci.finish != 'nonfoil' THEN ci.quantity ELSE 0 END) AS foils,
           SUM(CASE WHEN ci.proxy THEN ci.quantity ELSE 0 END) AS proxies,
           SUM(CASE WHEN ci.printing_confidence = 'guessed' THEN ci.quantity ELSE 0 END) AS guessed,
           MIN(p.image_normal) AS image,
           MIN(p.image_small) AS image_small,
           SUM(CASE WHEN ci.proxy THEN 0 ELSE ci.quantity * (${STACK_PRICE}) END) AS value,
           MAX(ci.added_at) AS added_at,
           ${f.group ? GROUP_KEY[f.group] : sql`NULL`} AS group_key
    FROM collection_items ci
    JOIN cards c ON c.oracle_id = ci.oracle_id
    JOIN printings p ON p.id = ci.printing_id
    WHERE ${w}
    GROUP BY c.oracle_id
    ORDER BY ${f.group ? sql.raw(f.group === "set" ? "group_key DESC, " : "group_key, ") : sql``}${orderBy(f)}
    LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
    (opts.totals ?? collectionTotals)(db, f),
  ]);
  const cards: CollectionCard[] = rows.map((r) => ({
    oracleId: String(r.oracle_id),
    name: String(r.name),
    typeLine: String(r.type_line),
    manaCost: (r.mana_cost as string) ?? null,
    cmc: Number(r.cmc),
    colorIdentity: String(r.color_identity),
    edhrecRank: r.edhrec_rank == null ? null : Number(r.edhrec_rank),
    canBeCommander: Boolean(r.can_be_commander),
    legalCommander: String(r.legal_commander),
    quantity: Number(r.quantity),
    stacks: Number(r.stacks),
    foils: Number(r.foils),
    proxies: Number(r.proxies),
    guessed: Number(r.guessed),
    image: (r.image as string) ?? null,
    imageSmall: (r.image_small as string) ?? null,
    value: r.value == null ? null : Number(r.value),
    addedAt: String(r.added_at),
    ...(f.group && r.group_key != null ? { group: groupLabel(f.group, String(r.group_key)) } : {}),
  }));
  const unique = summary.cards;
  return {
    cards,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(unique / pageSize)),
    /** Every card the view matches (basic lands included: it counts the pages), its copies and value. */
    totals: { unique, copies: summary.copies, value: summary.value },
    /** The collection line for the view (collectionTotals). */
    summary,
  };
}

/**
 * A stack priced by a fallback rather than its own printing and finish: a guessed printing (priced
 * at the card's cheapest), or a finish with no price of its own. The check is N4 in
 * docs/design/evidence/numbers.sql.
 */
const ESTIMATED_PRICE = sql`(ci.printing_confidence = 'guessed'
  OR (ci.finish = 'foil' AND p.price_usd_foil IS NULL)
  OR (ci.finish = 'etched' AND p.price_usd_etched IS NULL)
  OR (ci.finish = 'nonfoil' AND p.price_usd IS NULL))`;

/** Basic lands, by the same rule as `isBasicLand` in src/lib/deck/build.ts. */
const BASIC_LAND = sql`(c.name IN ('Plains', 'Island', 'Swamp', 'Mountain', 'Forest', 'Wastes') OR c.name LIKE 'Snow-Covered %')`;

export type CollectionTotals = {
  /** R1: every copy, proxies included. */
  copies: number;
  /** How many of those copies are proxies. */
  proxies: number;
  /** R2: distinct cards, without basic lands. */
  unique: number;
  /** Distinct cards, basic lands included (how many rows the Collection list has). */
  cards: number;
  /** R3: STACK_PRICE over real copies (proxies are never valued), in US dollars. */
  value: number | null;
  /** Real copies whose price came from a similar printing or another finish, so the value is "≈". */
  estimated: number;
  /** Real copies with no price at all, left out of the value. */
  unpriced: number;
};

/**
 * The collection line (R1 · R2 · R3 in docs/design/3-numbers-audit.md) for whatever the filters
 * match. Copies and value are the same sums as `queryCollection`'s totals; unique leaves out basic
 * lands, and the value says how many copies it estimated or couldn't price.
 */
export async function collectionTotals(db: Db, f: CollectionFilters = {}): Promise<CollectionTotals> {
  const [r] = await db.all<Record<string, number | null>>(sql`
    SELECT COALESCE(SUM(ci.quantity), 0) AS copies,
           COALESCE(SUM(CASE WHEN ci.proxy THEN ci.quantity ELSE 0 END), 0) AS proxies,
           COUNT(DISTINCT CASE WHEN ${BASIC_LAND} THEN NULL ELSE c.oracle_id END) AS unique_cards,
           COUNT(DISTINCT c.oracle_id) AS all_cards,
           SUM(CASE WHEN ci.proxy THEN 0 ELSE ci.quantity * (${STACK_PRICE}) END) AS value,
           COALESCE(SUM(CASE WHEN NOT ci.proxy AND (${STACK_PRICE}) IS NOT NULL AND ${ESTIMATED_PRICE} THEN ci.quantity ELSE 0 END), 0) AS estimated,
           COALESCE(SUM(CASE WHEN NOT ci.proxy AND (${STACK_PRICE}) IS NULL THEN ci.quantity ELSE 0 END), 0) AS unpriced
    FROM collection_items ci
    JOIN cards c ON c.oracle_id = ci.oracle_id
    JOIN printings p ON p.id = ci.printing_id
    WHERE ${where(f)}`);
  return {
    copies: Number(r?.copies ?? 0),
    proxies: Number(r?.proxies ?? 0),
    unique: Number(r?.unique_cards ?? 0),
    cards: Number(r?.all_cards ?? 0),
    value: r?.value == null ? null : Number(r.value),
    estimated: Number(r?.estimated ?? 0),
    unpriced: Number(r?.unpriced ?? 0),
  };
}

/**
 * Sets that appear in the collection, for the set filter. CROSS JOIN makes SQLite walk your
 * collection and look each printing up; with a plain JOIN it walked all ~110,000 printings in set
 * order instead (150 ms, and every printing counted as a row read on Turso, on each Collection visit).
 */
export async function collectionSets(db: Db) {
  return db.all<{ code: string; name: string; copies: number }>(sql`
    SELECT p.set_code AS code, p.set_name AS name, SUM(ci.quantity) AS copies
    FROM collection_items ci CROSS JOIN printings p ON p.id = ci.printing_id
    GROUP BY p.set_code ORDER BY p.set_name`);
}

/** A set's name, for the Collection page's set filter chip (the full list loads when the filters open). */
export async function setName(db: Db, code: string): Promise<string | undefined> {
  const [row] = await db.all<{ name: string }>(sql`SELECT set_name AS name FROM printings WHERE set_code = ${code} LIMIT 1`);
  return row?.name;
}

/** Everything owned of one card: the card, and each stack with its printing. */
export async function ownedCard(db: Db, oracleId: string) {
  const [card] = await db.all<Record<string, unknown>>(sql`SELECT * FROM cards WHERE oracle_id = ${oracleId}`);
  if (!card) return undefined;
  const stacks = await db.all<Record<string, unknown>>(sql`
    SELECT ci.*, p.set_code, p.set_name, p.collector_number, p.rarity, p.image_normal, p.image_small, p.finishes,
           (${STACK_PRICE}) AS unit_price
    FROM collection_items ci JOIN printings p ON p.id = ci.printing_id JOIN cards c ON c.oracle_id = ci.oracle_id
    WHERE ci.oracle_id = ${oracleId}
    ORDER BY p.released_at DESC, ci.finish, ci.location`);
  return { card, stacks };
}
