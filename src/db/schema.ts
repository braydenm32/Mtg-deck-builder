import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Pod } from "@/lib/deck/pod";

/**
 * One row per gameplay card (Scryfall "oracle" card). Deckbuilding works at this level:
 * a deck wants "Sol Ring", not a particular printing of it.
 */
export const cards = sqliteTable(
  "cards",
  {
    oracleId: text("oracle_id").primaryKey(),
    name: text("name").notNull(),
    /** Lowercased, accent-stripped, punctuation-light name for matching. */
    normName: text("norm_name").notNull(),
    /** Normalised front-face name, so "Fable of the Mirror-Breaker" matches the full DFC name. */
    normFrontName: text("norm_front_name").notNull(),
    manaCost: text("mana_cost"),
    cmc: real("cmc").notNull().default(0),
    typeLine: text("type_line").notNull().default(""),
    oracleText: text("oracle_text").notNull().default(""),
    /** WUBRG letters in canonical order, e.g. "BG". Empty string = colourless. */
    colors: text("colors").notNull().default(""),
    colorIdentity: text("color_identity").notNull().default(""),
    keywords: text("keywords", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    layout: text("layout").notNull().default("normal"),
    legalCommander: text("legal_commander").notNull().default("not_legal"),
    /** True when the card can be your commander (legendary creature, or says so). */
    canBeCommander: integer("can_be_commander", { mode: "boolean" }).notNull().default(false),
    edhrecRank: integer("edhrec_rank"),
    gameChanger: integer("game_changer", { mode: "boolean" }).notNull().default(false),
    /** Has at least one paper printing (set after each sync). Digital-only cards can't be owned. */
    paper: integer("paper", { mode: "boolean" }).notNull().default(true),
    /** Image of the default printing, used when we only know the oracle card. */
    imageNormal: text("image_normal"),
    imageSmall: text("image_small"),
    cardFaces: text("card_faces", { mode: "json" }).$type<CardFace[] | null>(),
    priceUsd: real("price_usd"),
    /**
     * Tokens and emblems the card makes (Scryfall's all_parts with component "token"): the token
     * printing's Scryfall ID and name. Null until the card data is downloaded again after this column
     * was added; [] when it makes none.
     */
    tokens: text("tokens", { mode: "json" }).$type<{ id: string; name: string }[] | null>(),
    /** A card you made up (a playtest card, or one not printed yet): no printings, and syncs leave it alone. */
    custom: integer("custom", { mode: "boolean" }).notNull().default(false),
    /**
     * Every look any of its printings has (full art, borderless, "artist:Name", ...; see
     * src/lib/aesthetic/looks.ts), so the builder knows a card comes in a look without reading its
     * printings. Worked out from `printings.looks` after each card download.
     */
    looks: text("looks", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    /**
     * Scryfall's oracle tags on this card itself (Tagger's "mass-bounce", "removal-exile"...), from the
     * oracle_tags download (src/lib/cards/oracle-tags.ts); card downloads leave it alone. Null until then.
     */
    otags: text("otags", { mode: "json" }).$type<string[] | null>(),
    /** The deck jobs Tagger's tags give the card (ramp, draw, removal...), a second opinion beside the app's own. */
    taggerRoles: text("tagger_roles", { mode: "json" }).$type<string[] | null>(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("cards_norm_name_idx").on(t.normName),
    index("cards_norm_front_name_idx").on(t.normFrontName),
    index("cards_color_identity_idx").on(t.colorIdentity),
  ],
);

export type CardFace = {
  name: string;
  manaCost?: string;
  typeLine?: string;
  oracleText?: string;
  imageNormal?: string;
  imageSmall?: string;
};

/** One row per physical printing (Scryfall card object). Collection items point here. */
export const printings = sqliteTable(
  "printings",
  {
    id: text("id").primaryKey(), // Scryfall ID
    oracleId: text("oracle_id").notNull(),
    name: text("name").notNull(),
    setCode: text("set_code").notNull(),
    setName: text("set_name").notNull(),
    collectorNumber: text("collector_number").notNull(),
    lang: text("lang").notNull().default("en"),
    rarity: text("rarity").notNull().default("common"),
    /** Scryfall set_type: expansion, core, masters, commander, box (Secret Lair), promo, ... */
    setType: text("set_type").notNull().default("expansion"),
    /** 0 for a regular printing; higher for promos, Secret Lair, showcase/borderless, serialized... Used to guess a printing from a name. */
    variantRank: integer("variant_rank").notNull().default(0),
    finishes: text("finishes", { mode: "json" }).$type<string[]>().notNull().default(sql`'["nonfoil"]'`),
    tcgplayerId: integer("tcgplayer_id"),
    releasedAt: text("released_at"),
    imageNormal: text("image_normal"),
    imageSmall: text("image_small"),
    priceUsd: real("price_usd"),
    priceUsdFoil: real("price_usd_foil"),
    priceUsdEtched: real("price_usd_etched"),
    /** Cardmarket's trend price in euros (Scryfall's `eur` and `eur_foil`). */
    priceEur: real("price_eur"),
    priceEurFoil: real("price_eur_foil"),
    /**
     * How the printing looks: "fullart", "borderless", "showcase", "extendedart", "retro",
     * "textless", "secretlair", "foil" / "etched" (comes in that finish) and "artist:Name"
     * (src/lib/aesthetic/looks.ts). For decks built around a look.
     */
    looks: text("looks", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    /** Scryfall's ID for the artwork (the front face's): printings that share a picture share it. */
    illustrationId: text("illustration_id"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("printings_oracle_idx").on(t.oracleId),
    index("printings_illustration_idx").on(t.illustrationId),
    index("printings_set_num_idx").on(t.setCode, t.collectorNumber),
    // Pre-2015 cards print only "74/175" with no set code, so the scanner looks a number up across sets.
    index("printings_num_idx").on(t.collectorNumber),
    index("printings_tcgplayer_idx").on(t.tcgplayerId),
  ],
);

export const importBatches = sqliteTable("import_batches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  source: text("source").notNull(),
  filename: text("filename"),
  createdAt: text("created_at").notNull(),
  rowCount: integer("row_count").notNull().default(0),
  matchedCount: integer("matched_count").notNull().default(0),
  unmatchedCount: integer("unmatched_count").notNull().default(0),
  /** "add" keeps existing cards; "replace" wiped the collection before this import. */
  mode: text("mode").notNull().default("add"),
  /**
   * Imports made before December 2026: this source's collection rows as they were before the import,
   * for Undo. Newer imports keep `changes` instead.
   */
  snapshot: text("snapshot", { mode: "json" }).$type<Record<string, unknown>[]>(),
  /**
   * What the import did to each stack it touched (made, changed or removed), so Undo can reverse
   * exactly that and nothing else: see ImportChanges in src/lib/collection/import.ts.
   */
  changes: text("changes", { mode: "json" }).$type<Record<string, unknown>>(),
  undoneAt: text("undone_at"),
  /** What the import did, kept for the review page: see ImportResult in lib/collection/import.ts. */
  result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
});

/**
 * One row per (printing, finish, condition, language, location, flags) stack the user owns.
 * Decks will later point at these rows, so we always know which copies are spoken for.
 */
export const collectionItems = sqliteTable(
  "collection_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    printingId: text("printing_id").notNull(),
    oracleId: text("oracle_id").notNull(),
    quantity: integer("quantity").notNull().default(1),
    finish: text("finish").notNull().default("nonfoil"),
    /** Empty string when unknown, so the unique stack index treats it as a value (SQLite NULLs never collide). */
    condition: text("condition").notNull().default(""),
    lang: text("lang").notNull().default("en"),
    /** Box, binder or other container name; empty string when none. */
    location: text("location").notNull().default(""),
    altered: integer("altered", { mode: "boolean" }).notNull().default(false),
    signed: integer("signed", { mode: "boolean" }).notNull().default(false),
    misprint: integer("misprint", { mode: "boolean" }).notNull().default(false),
    proxy: integer("proxy", { mode: "boolean" }).notNull().default(false),
    purchasePrice: real("purchase_price"),
    /**
     * "exact": the source named this printing (Scryfall ID, TCGplayer ID, set + number).
     * "guessed": we only knew the name (or the printing doesn't come in the stated finish), so the UI can ask.
     */
    printingConfidence: text("printing_confidence").notNull().default("exact"),
    /** Why a guess was made, e.g. "No PELD #303s; used MUL #4 (same card)". */
    matchNote: text("match_note").notNull().default(""),
    /** How this card got here: "csv:mythic-tools", "text", later "scanner". */
    source: text("source").notNull(),
    batchId: integer("batch_id"),
    addedAt: text("added_at").notNull(),
    /** Your own labels for the stack ("cube", "lent to Sam"); "trade" puts it on the for-trade list. */
    tags: text("tags", { mode: "json" }).$type<string[]>(),
    /**
     * When the stack last changed (ISO time), set by every write. A device sends the value it last
     * saw with a change to a copy count or tags, and the server turns the change down when the stack
     * has changed since (another device got there first). Compared for equality only, never order.
     * Null only on a database that missed the backfill (drizzle/0023).
     */
    updatedAt: text("updated_at")
      .$defaultFn(() => new Date().toISOString())
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index("collection_oracle_idx").on(t.oracleId),
    // Cards that need a home (location '' and not a proxy, Today and the Collection's filter) and
    // the list of your places, without reading every stack.
    index("collection_location_idx").on(t.location, t.proxy),
    uniqueIndex("collection_stack_uq").on(
      t.printingId,
      t.finish,
      t.lang,
      t.condition,
      t.location,
      t.altered,
      t.signed,
      t.misprint,
      t.proxy,
      // Stacks from different sources stay separate, so re-importing one app's export never
      // touches cards you scanned or added by hand.
      t.source,
    ),
  ],
);

/**
 * What happened to the collection, newest last: copies added (by hand, scan or import), removed,
 * moved, retagged or sold. Kept for the activity page and the sold-cards total; nothing reads it to
 * work out what you own.
 */
export const collectionEvents = sqliteTable(
  "collection_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: text("at").notNull(),
    /** add, import, remove, count, move, sold, change (printing, finish, condition, language or proxy corrected), trade */
    kind: text("kind").$type<"add" | "import" | "remove" | "count" | "move" | "sold" | "change" | "trade">().notNull(),
    /** Null for an import (it covers many cards). */
    oracleId: text("oracle_id"),
    printingId: text("printing_id"),
    /** Copies: added (+) or taken out (−). */
    quantity: integer("quantity").notNull().default(0),
    /** Sold: what each copy fetched, in US dollars. */
    priceUsd: real("price_usd"),
    /** A line of detail: the source, "Binder 1 → Trade box", the buyer. */
    detail: text("detail").notNull().default(""),
  },
  (t) => [index("collection_events_at_idx").on(t.at)],
);

/** Rows we couldn't match to a Scryfall printing, kept for the review screen. */
export const unmatchedRows = sqliteTable("unmatched_rows", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  batchId: integer("batch_id").notNull(),
  rowNumber: integer("row_number").notNull(),
  name: text("name"),
  setCode: text("set_code"),
  collectorNumber: text("collector_number"),
  quantity: integer("quantity").notNull().default(1),
  reason: text("reason").notNull(),
  raw: text("raw", { mode: "json" }).$type<Record<string, string>>().notNull(),
  /** Set when you've dealt with the row: "added" (you added the card another way) or "not-owned". */
  resolution: text("resolution"),
  resolvedAt: text("resolved_at"),
});

/** Cards you want that no deck asks for (the want list's own adds): how many more copies to get. */
export const wants = sqliteTable("wants", {
  oracleId: text("oracle_id").primaryKey(),
  quantity: integer("quantity").notNull().default(1),
  addedAt: text("added_at").notNull(),
});

/**
 * The daily price check's last look at each printing you own (src/lib/prices/daily.ts). Kept apart
 * from `printings`, which the weekly card download also writes, so no change is missed.
 */
export const priceSeen = sqliteTable("price_seen", {
  printingId: text("printing_id").primaryKey(),
  usd: real("usd"),
  usdFoil: real("usd_foil"),
  usdEtched: real("usd_etched"),
  seenAt: text("seen_at").notNull(),
});

/**
 * A printing's price on the days it changed (not every printing every day), with the price before,
 * so "this week" needs only the last week's rows. Only printings you own are tracked.
 */
export const priceHistory = sqliteTable(
  "price_history",
  {
    printingId: text("printing_id").notNull(),
    /** YYYY-MM-DD (UTC). */
    date: text("date").notNull(),
    usd: real("usd"),
    usdFoil: real("usd_foil"),
    usdEtched: real("usd_etched"),
    wasUsd: real("was_usd"),
    wasUsdFoil: real("was_usd_foil"),
    wasUsdEtched: real("was_usd_etched"),
  },
  (t) => [primaryKey({ columns: [t.printingId, t.date] }), index("price_history_date_idx").on(t.date)],
);

/** The collection's value once a day, for the chart on the Value page. */
export const valueHistory = sqliteTable("value_history", {
  date: text("date").primaryKey(),
  /** US dollars, proxies left out (the same total as the Collection page). */
  usd: real("usd"),
  copies: integer("copies").notNull(),
});

/** Small key/value store: bulk sync timestamps and similar bookkeeping. */
/**
 * Writes a device may send twice (its answer was lost, so the outbox tried again): the key each
 * one carried (the Idempotency-Key header) and the answer it got, so a repeat gets that answer back
 * instead of adding the copies or recording the sale again. Rows older than a month are cleared now
 * and then (src/lib/idempotency.ts).
 */
export const requestKeys = sqliteTable(
  "request_keys",
  {
    key: text("key").primaryKey(),
    at: text("at").notNull(),
    /** The answer's HTTP status and body; null until the route has answered. */
    status: integer("status"),
    answer: text("answer", { mode: "json" }),
  },
  (t) => [index("request_keys_at_idx").on(t.at)],
);

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/**
 * Scryfall's art tags (Tagger's "artwork" tags: vampire, moon, blood, castle...), from its art_tags
 * download (src/lib/aesthetic/art-tags.ts), for decks built around what their pictures show. One row
 * per tag; its pictures are artwork IDs packed 22 characters each (base64url of the UUID).
 */
/**
 * Saved vibes ("sexy", "cozy tavern"): a phrase scored against every card's artwork with CLIP
 * (src/lib/vibes), tuned with thumbs up and down on artworks. A deck's look can use one.
 */
export const vibes = sqliteTable("vibes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  phrase: text("phrase").notNull(),
  /** The phrase's CLIP text embedding: 512 float32s, base64. */
  embedding: text("embedding").notNull(),
  /** Artwork (illustration) IDs you gave a thumbs up or down. */
  likes: text("likes", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  dislikes: text("dislikes", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const artTags = sqliteTable("art_tags", {
  slug: text("slug").primaryKey(),
  label: text("label").notNull(),
  /** Pictures with this tag (not its child tags'), packed: see packIds in art-tags.ts. */
  illustrations: text("illustrations").notNull().default(""),
  /** Narrower tags ("baron-sengir" under "vampire"): their pictures count for this tag too. */
  children: text("children", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  /** Other names people search for ("bloody" for blood). */
  aliases: text("aliases", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Scryfall's oracle tags (Tagger's "function" tags: removal, ramp, mass-bounce, sacrifice-outlet...),
 * from its oracle_tags download (src/lib/cards/oracle-tags.ts), for `otag:` searches and as a second
 * opinion on a card's job. One row per tag; `cards` holds the oracle IDs of the tag and every tag
 * under it (removal covers spot-removal, mass-bounce...), so a search reads one row.
 */
export const oracleTags = sqliteTable("oracle_tags", {
  slug: text("slug").primaryKey(),
  label: text("label").notNull(),
  /** Oracle IDs of the cards with this tag or a narrower one, as a JSON list (searched with json_each). */
  cards: text("cards", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  /** How many cards, for the picker and for telling a fine tag (mass-bounce) from a broad one. */
  size: integer("size").notNull().default(0),
});

/** EDHREC's typical deck for a commander, from its page (src/lib/deck/typical.ts). */
export type TypicalDeck = {
  /** Decks the page is built from. */
  decks: number;
  lands?: number;
  basics?: number;
  nonbasics?: number;
  /** Average count of each card type: creature, instant, sorcery, artifact, enchantment, planeswalker, battle. */
  types: Record<string, number>;
  /** Spells by mana value (0..7, 7 meaning 7 or more), as EDHREC's curve has them. */
  curve: number[];
  /** Decks at each bracket, by EDHREC's own bracket numbers ("1".."5"). */
  brackets: Record<string, number>;
};

/** What a commander page's summary column holds. */
export type EdhrecPageSummary = {
  /** The 100 cards its decks play most (basic lands left out), most played first. */
  top: string[];
  typical: TypicalDeck;
};

/** Cached EDHREC JSON pages (commander, commander + theme, theme/tag), refreshed after a week. */
export const edhrecCache = sqliteTable("edhrec_cache", {
  key: text("key").primaryKey(), // e.g. "commanders/korvold-fae-cursed-king/aristocrats"
  json: text("json").notNull(),
  fetchedAt: text("fetched_at").notNull(),
  /** HTTP status of the last fetch; 404 is cached too so we don't keep asking. */
  status: integer("status").notNull().default(200),
  /**
   * A commander page's few numbers, small enough to read many at once (src/lib/deck/typical.ts): the
   * 100 cards its decks play most and the typical deck's lands, types, curve and brackets. Written
   * with the page; null for other pages and for pages cached before it existed (filled on first read).
   */
  summary: text("summary", { mode: "json" }).$type<EdhrecPageSummary>(),
});

export const decks = sqliteTable("decks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  commanderOracleId: text("commander_oracle_id").notNull(),
  /** Second commander for partner / background / friends forever pairs. */
  partnerOracleId: text("partner_oracle_id"),
  /** EDHREC theme slug, e.g. "aristocrats", or null for a general build. */
  theme: text("theme"),
  colorIdentity: text("color_identity").notNull().default(""),
  notes: text("notes").notNull().default(""),
  /**
   * idea: just a list, claims no copies. building / built: claims the copies placed in it.
   * retired: keeps the list but releases its copies (decks are archived, never deleted by default).
   */
  status: text("status").$type<"idea" | "building" | "built" | "retired">().notNull().default("building"),
  /** Builder settings used for the last build (targets, suggestUnowned, maxPrice). */
  settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>().notNull().default(sql`'{}'`),
  /** The read-only link's key (/s/<token>), or null when the deck isn't shared. */
  shareToken: text("share_token").unique(),
  /** A folder name for grouping on My decks ("Pod night", "Ideas to try"), or null. */
  folder: text("folder"),
  /** Pinned decks lead My decks. */
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Cards in a deck. Owned cards point at the physical stack they come from (`collectionItemId`),
 * so a copy can't silently be in two decks. Cards you don't own are suggestions to buy or proxy.
 */
export const deckCards = sqliteTable(
  "deck_cards",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deckId: integer("deck_id").notNull(),
    oracleId: text("oracle_id").notNull(),
    quantity: integer("quantity").notNull().default(1),
    /** "main" (the 99), "maybe" (considering), "wanted" (the builder wanted it but every copy is in another deck) */
    board: text("board").notNull().default("main"),
    /** Main role: land, ramp, draw, removal, wipe, tutor, counter, protection, theme, other */
    role: text("role").notNull().default("other"),
    /** Null when the card comes from the collection; otherwise "buy" or "proxy" (a suggestion). */
    acquire: text("acquire"),
    collectionItemId: integer("collection_item_id"),
    /** Kept by the user: rebuilding the deck won't remove it. */
    locked: integer("locked", { mode: "boolean" }).notNull().default(false),
    addedBy: text("added_by").notNull().default("builder"),
    score: real("score"),
    /** EDHREC synergy with this commander (-1..1), used to decide which deck gets a shared card. */
    synergy: real("synergy"),
    reason: text("reason").notNull().default(""),
    /** Roles you set for this card in this deck (replaces the automatic ones; [] = none). Null = automatic. */
    roles: text("roles", { mode: "json" }).$type<string[] | null>(),
    /** Your own labels for the card in this deck ("Wincon", "Swap out"). */
    tags: text("tags", { mode: "json" }).$type<string[] | null>(),
    /** The printing whose picture the deck shows for this card (null: the card's usual picture). */
    printingId: text("printing_id"),
  },
  (t) => [
    index("deck_cards_deck_idx").on(t.deckId),
    index("deck_cards_oracle_idx").on(t.oracleId),
    // The copies decks hold, by stack: the Collection's is:free / is:indeck / deck: searches read only
    // these rows, not every deck card.
    index("deck_cards_item_idx").on(t.collectionItemId),
  ],
);

/** One row of a deck as it was, for its history (src/lib/deck/history.ts). */
export type SnapshotRow = {
  oracleId: string;
  name: string;
  quantity: number;
  board: string;
  role: string;
  acquire: string | null;
  locked: boolean;
  addedBy: string;
  reason: string;
  roles: string[] | null;
  tags: string[] | null;
};

/**
 * A deck's main deck and Maybe list as they were at a moment: kept when the deck changes (at most
 * one an hour) and before a rebuild or a restore, so any version can be put back.
 */
export const deckSnapshots = sqliteTable(
  "deck_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deckId: integer("deck_id").notNull(),
    at: text("at").notNull(),
    /** "changes", "before-rebuild", "before-restore". */
    reason: text("reason").notNull().default("changes"),
    /** The rows' fingerprint, so an unchanged deck isn't saved again. */
    hash: text("hash").notNull(),
    rows: text("rows", { mode: "json" }).$type<SnapshotRow[]>().notNull(),
  },
  (t) => [index("deck_snapshots_deck_idx").on(t.deckId, t.at)],
);

/** Games you played with a deck, for its win rate. */
export const games = sqliteTable(
  "games",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deckId: integer("deck_id").notNull(),
    /** YYYY-MM-DD. */
    playedAt: text("played_at").notNull(),
    result: text("result").$type<"win" | "loss" | "draw">().notNull(),
    /** Players in the pod, you included. */
    players: integer("players").notNull().default(4),
    turns: integer("turns"),
    notes: text("notes").notNull().default(""),
    /** The pod, when noted: your seat (1 goes first), the other players' commanders by name, and how the game ended. */
    pod: text("pod", { mode: "json" }).$type<Pod>(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("games_deck_idx").on(t.deckId)],
);

/** Card packages: a named group of cards (a removal suite, a combo, a land pack) to drop into any deck. */
export const packages = sqliteTable("packages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  notes: text("notes").notNull().default(""),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const packageCards = sqliteTable(
  "package_cards",
  {
    packageId: integer("package_id").notNull(),
    oracleId: text("oracle_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.packageId, t.oracleId] })],
);

/**
 * "Tell me when this card's price crosses a line" (src/lib/prices/alerts.ts). Each alert watches one
 * printing in one finish, so the daily price check only has to look at that printing as well as the
 * ones you own. An alert goes off once (firedAt) and shows on Today until you clear it.
 */
export const priceAlerts = sqliteTable(
  "price_alerts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    oracleId: text("oracle_id").notNull(),
    printingId: text("printing_id").notNull(),
    finish: text("finish").notNull().default("nonfoil"),
    /** "below" (a card to buy) or "above" (a card to sell). */
    direction: text("direction", { enum: ["below", "above"] }).notNull(),
    /** The line, in US dollars (typed in your currency and stored in US dollars, like every price). */
    usd: real("usd").notNull(),
    createdAt: text("created_at").notNull(),
    firedAt: text("fired_at"),
    /** The price when it went off (US$). */
    firedUsd: real("fired_usd"),
  },
  (t) => [index("price_alerts_fired_idx").on(t.firedAt)],
);
