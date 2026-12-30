import { and, eq, inArray, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { gunzipSync, gzipSync } from "node:zlib";
import { cards, collectionItems, deckCards, deckSnapshots, decks, games, meta, printings } from "@/db/schema";
import { NotFoundError } from "@/lib/errors";
import { recordVersion } from "./history";
import { cardsByName } from "@/lib/cards/lookup";
import { colorString, identityWithin, normName } from "@/lib/cards/normalize";
import { NON_DECK_LAYOUTS } from "@/lib/cards/rows";
import { commanderData, edhrecEnabled, type EdhrecCard } from "@/lib/edhrec/client";
import { buildDeck, DEFAULT_TARGETS, isBasicLand, type BuildResult, type Candidate, type Role } from "./build";
import { fillAnyNumber } from "./any-number";
import type { Bracket } from "./bracket";
import { parseDecklist } from "./decklist";
import { deckEntries } from "./entries";
import { cachedDeckCombos } from "@/lib/spellbook/client";
import { buildNote, checkCombosAfterBuild, comboPairs, landPlanFor } from "./build-notes";
import { cardRoles } from "./roles";
import { pairing, pairProblem } from "./validate";
import { themeLabel, themeParts, themeScore } from "./themes";
import { lookFitter, type LookFitter } from "@/lib/aesthetic/data";
import { FITS, hasAesthetic } from "@/lib/aesthetic/settings";

import { CLAIMING, cutOf, kitOf, targetBracketOf, withCut, withoutCut, withoutKit, type BuildSettings, type DeckKit, type DeckStatus } from "./status";

export type Deck = typeof decks.$inferSelect;
export type DeckCard = typeof deckCards.$inferSelect;
export const DECK_STATUSES: DeckStatus[] = ["idea", "building", "built", "retired"];
export { CLAIMING, cutOf, DEFAULT_TARGET_BRACKET, STATUS_LABEL, targetBracketOf, type BuildSettings, type DeckStatus } from "./status";

type CardRow = typeof cards.$inferSelect;
type Stack = typeof collectionItems.$inferSelect;

const BASIC_BY_COLOUR: Record<string, string> = { W: "Plains", U: "Island", B: "Swamp", R: "Mountain", G: "Forest", C: "Wastes" };
const now = () => new Date().toISOString();
const chunks = <T,>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** Roles for a card, from the shared role tagger (a cards row is a DeckCardInput). */
function rolesOf(c: Parameters<typeof cardRoles>[0]): Role[] {
  return cardRoles(c);
}

/**
 * Owned copies per card. Proxies count as owned (Brayden plays them), so `owned` includes them and
 * `real` is the non-proxy share, kept for display. Placement prefers real copies.
 */
export async function ownership(db: Db, oracleIds?: string[]) {
  const rows = await db
    .select()
    .from(collectionItems)
    .where(oracleIds ? inArray(collectionItems.oracleId, oracleIds.length ? oracleIds : ["-"]) : undefined);
  const m = new Map<string, { owned: number; real: number; stacks: Stack[] }>();
  for (const r of rows) {
    const o = m.get(r.oracleId) ?? { owned: 0, real: 0, stacks: [] };
    o.owned += r.quantity;
    if (!r.proxy) o.real += r.quantity;
    o.stacks.push(r);
    m.set(r.oracleId, o);
  }
  return m;
}

/** Every copy placed in a claiming deck (the 99 and the commanders), one row per deck card. */
async function placementRows(db: Db) {
  return db
    .select({
      deckId: deckCards.deckId,
      deckName: decks.name,
      oracleId: deckCards.oracleId,
      quantity: deckCards.quantity,
      itemId: deckCards.collectionItemId,
    })
    .from(deckCards)
    .innerJoin(decks, eq(decks.id, deckCards.deckId))
    .where(and(inArray(decks.status, CLAIMING), inArray(deckCards.board, ["main", "commander"]), sql`${deckCards.collectionItemId} IS NOT NULL`));
}

type PlacementRow = Awaited<ReturnType<typeof placementRows>>[number];

/** Placements per card (with which decks) and per collection stack, leaving out one deck if asked. */
function tallyPlacements(rows: readonly PlacementRow[], excludeDeckId?: number) {
  const byCard = new Map<string, { copies: number; decks: { id: number; name: string }[] }>();
  const byStack = new Map<number, number>();
  for (const r of rows) {
    if (excludeDeckId && r.deckId === excludeDeckId) continue;
    const c = byCard.get(r.oracleId) ?? { copies: 0, decks: [] };
    c.copies += r.quantity;
    if (!c.decks.some((d) => d.id === r.deckId)) c.decks.push({ id: r.deckId, name: r.deckName });
    byCard.set(r.oracleId, c);
    byStack.set(r.itemId!, (byStack.get(r.itemId!) ?? 0) + r.quantity);
  }
  return { byCard, byStack };
}

/** Copies placed in claiming decks (the 99 and the commanders): per card (with which decks) and per collection stack. */
export async function placements(db: Db, opts: { excludeDeckId?: number } = {}) {
  return tallyPlacements(await placementRows(db), opts.excludeDeckId);
}

/**
 * What you own of every card, and where its copies are placed, for the device to work out a card
 * added offline (GET /api/collection/owned): [oracleId, owned, real, claiming decks that want it,
 * [deckId, copies][]] per owned card, and the claiming decks' names.
 */
export async function ownedSummary(db: Db) {
  const [owned, placed, wanted] = await Promise.all([
    db
      .select({
        oracleId: collectionItems.oracleId,
        owned: sql<number>`SUM(${collectionItems.quantity})`,
        real: sql<number>`SUM(CASE WHEN ${collectionItems.proxy} THEN 0 ELSE ${collectionItems.quantity} END)`,
      })
      .from(collectionItems)
      .groupBy(collectionItems.oracleId),
    placementRows(db),
    db
      .select({ oracleId: deckCards.oracleId, n: sql<number>`COUNT(DISTINCT ${deckCards.deckId})` })
      .from(deckCards)
      .innerJoin(decks, eq(decks.id, deckCards.deckId))
      .where(and(inArray(decks.status, CLAIMING), inArray(deckCards.board, ["commander", "main", "wanted"])))
      .groupBy(deckCards.oracleId),
  ]);
  const want = new Map(wanted.map((w) => [w.oracleId, Number(w.n)]));
  const where = new Map<string, [number, number][]>();
  const deckNames = new Map<number, string>();
  for (const r of placed) {
    deckNames.set(r.deckId, r.deckName);
    const list = where.get(r.oracleId) ?? [];
    const same = list.find(([id]) => id === r.deckId);
    if (same) same[1] += r.quantity;
    else list.push([r.deckId, r.quantity]);
    where.set(r.oracleId, list);
  }
  return {
    decks: [...deckNames.entries()],
    cards: owned
      .filter((o) => Number(o.owned) > 0)
      .map((o) => [o.oracleId, Number(o.owned), Number(o.real), want.get(o.oracleId) ?? 0, where.get(o.oracleId) ?? []] as OwnedRow),
  };
}

/** One owned card in ownedSummary(): oracle id, copies, real (not proxy) copies, decks wanting it, placements. */
export type OwnedRow = [oracleId: string, owned: number, real: number, wanted: number, placed: [deckId: number, copies: number][]];

export async function commandersOf(db: Db, deck: Pick<Deck, "commanderOracleId" | "partnerOracleId">) {
  const ids = [deck.commanderOracleId, deck.partnerOracleId].filter((x): x is string => !!x);
  const rows = await db.select().from(cards).where(inArray(cards.oracleId, ids));
  return ids.map((id) => rows.find((r) => r.oracleId === id)).filter((x): x is CardRow => !!x);
}

/**
 * EDHREC data for a deck: the theme page if there is one, else the general commander page. For a
 * mix of themes, the commander's page for each theme it has, merged (each card at its best). With a
 * bracket, the pages built from that bracket's decks when they're cached (see commanderData).
 */
export async function deckEdhrec(db: Db, commander: string, partner?: string, theme?: string | null, bracket?: Bracket) {
  if (!edhrecEnabled()) return undefined;
  try {
    const parts = themeParts(theme);
    if (parts.length) {
      const pages = (await Promise.all(parts.map((t) => commanderData(db, commander, { partner, theme: t, bracket }).catch(() => undefined)))).filter((p) => !!p?.cards.length);
      if (pages.length === 1) return pages[0];
      if (pages.length > 1) return mergeEdhrecPages(pages as NonNullable<(typeof pages)[number]>[]);
    }
    return await commanderData(db, commander, { partner, bracket });
  } catch {
    return undefined;
  }
}

/** Several of a commander's theme pages as one: every card once, with its best synergy and play rate. */
export function mergeEdhrecPages<P extends { numDecks: number; cards: EdhrecCard[] }>(pages: P[]): P {
  const byName = new Map<string, EdhrecCard>();
  for (const page of pages)
    for (const c of page.cards) {
      const had = byName.get(c.name);
      byName.set(
        c.name,
        had
          ? { ...had, synergy: Math.max(had.synergy, c.synergy), ...(c.lift !== undefined ? { lift: Math.max(had.lift ?? 0, c.lift) } : {}), inclusion: Math.max(had.inclusion, c.inclusion), numDecks: had.numDecks + c.numDecks }
          : c,
      );
    }
  return { ...pages[0], numDecks: pages.reduce((n, p) => n + p.numDecks, 0), cards: [...byName.values()] };
}

/**
 * Every colour identity within `identity`, as stored (WUBRG order, "" for colourless): "WB" gives
 * "", "W", "B", "WB". At most 32.
 */
export function identitySubsets(identity: string): string[] {
  let out = [""];
  for (const letter of colorString([...identity])) out = [...out, ...out.map((s) => s + letter)];
  return out;
}

/** What candidatePool, the role tagger, the theme score and the look fit read of a card. */
const POOL_COLUMNS = {
  oracleId: cards.oracleId,
  name: cards.name,
  normName: cards.normName,
  normFrontName: cards.normFrontName,
  manaCost: cards.manaCost,
  cmc: cards.cmc,
  typeLine: cards.typeLine,
  oracleText: cards.oracleText,
  colors: cards.colors,
  colorIdentity: cards.colorIdentity,
  keywords: cards.keywords,
  layout: cards.layout,
  legalCommander: cards.legalCommander,
  canBeCommander: cards.canBeCommander,
  edhrecRank: cards.edhrecRank,
  gameChanger: cards.gameChanger,
  cardFaces: cards.cardFaces,
  priceUsd: cards.priceUsd,
  looks: cards.looks,
};

export type PoolOptions = {
  excludeDeckId?: number;
  theme?: string | null;
  edhrec?: EdhrecCard[];
  /** Always include these cards (e.g. the deck's locked cards), whatever their legality or fit. */
  include?: string[];
  /** The deck's look: each candidate gets how well your copies and its printings fit it. */
  look?: LookFitter;
  /** Only these cards (a few hundred, not the whole catalogue): Today's news, src/lib/today/news.ts. */
  only?: string[];
};

/**
 * Every card the builder may consider for a commander's colour identity: everything you own that's
 * legal, plus unowned cards that EDHREC lists, that fit the theme, or that are Commander staples.
 */
export async function candidatePool(db: Db, identity: string, excludeIds: string[], opts: PoolOptions = {}): Promise<Candidate[]> {
  const include = new Set(opts.include ?? []);
  const exclude = new Set(excludeIds);
  // Only cards within the identity (through cards_color_identity_idx) and only the columns used:
  // the whole legal catalogue with every column was ~32 MB from the hosted database per build.
  const [rows, own, { byCard, byStack }] = await Promise.all([
    db
      .select(POOL_COLUMNS)
      .from(cards)
      .where(
        and(
          or(
            and(eq(cards.legalCommander, "legal"), eq(cards.paper, true), inArray(cards.colorIdentity, identitySubsets(identity))),
            include.size ? inArray(cards.oracleId, [...include]) : undefined,
          ),
          opts.only ? inArray(cards.oracleId, opts.only.length ? opts.only : ["-"]) : undefined,
        ),
      ),
    ownership(db, opts.only),
    placements(db, { excludeDeckId: opts.excludeDeckId }),
  ]);
  const edhrec = new Map<string, EdhrecCard>();
  for (const e of opts.edhrec ?? []) edhrec.set(normName(e.name), e);

  const pool: Candidate[] = [];
  for (const c of rows) {
    const forced = include.has(c.oracleId);
    if (exclude.has(c.oracleId) || (!forced && !identityWithin(c.colorIdentity, identity))) continue;
    if (!forced && /^(Token|Card|Emblem)\b/.test(c.typeLine)) continue;
    const o = own.get(c.oracleId);
    const e = edhrec.get(c.normName) ?? edhrec.get(c.normFrontName);
    const theme = themeScore({ name: c.name, typeLine: c.typeLine, oracleText: c.oracleText, keywords: c.keywords }, opts.theme);
    const staple = c.edhrecRank !== null && c.edhrecRank <= 1500;
    if (!forced && !o && !e && theme < 0.5 && !staple) continue;
    const placed = byCard.get(c.oracleId);
    let look: Candidate["look"];
    if (opts.look) {
      // Your free copies decide (all of them when every copy is in another deck, for "contested").
      const stacks = o?.stacks ?? [];
      const free = stacks.filter((s) => s.quantity - (byStack.get(s.id) ?? 0) > 0);
      const have = Math.max(0, ...(free.length ? free : stacks).map((s) => opts.look!.stack(s.id)));
      look = { have, any: Math.max(have, opts.look.card(c)) };
    }
    pool.push({
      oracleId: c.oracleId,
      name: c.name,
      typeLine: c.typeLine,
      oracleText: c.oracleText,
      manaCost: c.manaCost,
      cmc: c.cmc,
      colorIdentity: c.colorIdentity,
      edhrecRank: c.edhrecRank,
      priceUsd: c.priceUsd,
      gameChanger: c.gameChanger,
      owned: o?.owned ?? 0,
      available: Math.max(0, (o?.owned ?? 0) - (placed?.copies ?? 0)),
      usedIn: placed?.decks.map((d) => d.name),
      edhrec: e ? { synergy: e.synergy, inclusion: e.inclusion, ...(e.lift !== undefined ? { lift: e.lift, numDecks: e.numDecks } : {}) } : undefined,
      roles: rolesOf(c),
      theme,
      anyNumber: /a deck can have any number of cards named/i.test(c.oracleText),
      ...(look ? { look } : {}),
    });
  }
  return pool;
}

export type CreateDeckInput = {
  commanderOracleId: string;
  partnerOracleId?: string | null;
  theme?: string | null;
  name?: string;
  status?: DeckStatus;
  settings?: BuildSettings;
};

export async function createDeck(db: Db, input: CreateDeckInput): Promise<Deck> {
  const cmdrs = await commandersOf(db, { commanderOracleId: input.commanderOracleId, partnerOracleId: input.partnerOracleId ?? null });
  if (!cmdrs.length) throw new NotFoundError("Commander not found");
  const identity = colorString(cmdrs.flatMap((c) => [...c.colorIdentity]));
  const label = input.theme ? themeLabel(input.theme) : "";
  const name = input.name?.trim() || `${cmdrs[0].name.split(",")[0].split(" // ")[0]}${label ? ` ${label}` : ""}`;
  const [deck] = await db
    .insert(decks)
    .values({
      name,
      commanderOracleId: input.commanderOracleId,
      partnerOracleId: input.partnerOracleId ?? null,
      theme: input.theme ?? null,
      colorIdentity: identity,
      // New decks start as ideas: they hold no copies until you set them to Building.
      status: input.status ?? "idea",
      settings: input.settings ?? {},
      createdAt: now(),
      updatedAt: now(),
    })
    .returning();
  return deck;
}

/**
 * (Re)build a deck's main board. Locked cards and cards you added by hand stay; everything the
 * builder chose before is replaced. Owned cards are then placed on specific collection stacks.
 */
export async function rebuildDeck(db: Db, deckId: number, override: BuildSettings = {}): Promise<BuildResult> {
  const [deck] = await db.select().from(decks).where(eq(decks.id, deckId));
  if (!deck) throw new NotFoundError("Deck not found");
  const settings: BuildSettings = { ...(deck.settings as BuildSettings), ...override };
  const target = targetBracketOf(settings);
  // Keep the deck as it was, so the rebuild can be undone from its history; it only writes the
  // history, so the reads the build needs go alongside it.
  const [, cmdrs, existing, look, basicIds, spellbookCombos] = await Promise.all([
    recordVersion(db, deckId, "before-rebuild"),
    commandersOf(db, deck),
    db.select().from(deckCards).where(eq(deckCards.deckId, deckId)),
    lookFitter(db, settings.aesthetic),
    basicOracleIds(db),
    // Combos Spellbook found for this deck before, from the cache only: the build never waits on it.
    target <= 3 ? cachedDeckCombos(db, deckId) : Promise.resolve([]),
  ]);
  if (!cmdrs.length) throw new NotFoundError("Commander not found");
  const edh = await deckEdhrec(db, cmdrs[0].name, cmdrs[1]?.name, deck.theme, target);
  const locked = existing.filter((c) => c.board === "main" && c.locked);
  const lockedIds = new Set(locked.map((l) => l.oracleId));
  // Cards you cut stay out, and a card on the Maybe list isn't picked for the main deck as well.
  const leftOut = [...cutOf(settings), ...existing.filter((c) => c.board === "maybe").map((c) => c.oracleId)].filter((id) => !lockedIds.has(id));
  const pool = await candidatePool(db, deck.colorIdentity, [...cmdrs.map((c) => c.oracleId), ...leftOut], {
    excludeDeckId: deckId,
    theme: deck.theme,
    edhrec: edh?.cards,
    include: [...lockedIds],
    look,
  });
  const build = (lands?: number) =>
    buildDeck({
      commander: {
        name: cmdrs.map((c) => c.name).join(" + "),
        colorIdentity: deck.colorIdentity,
        gameChangers: cmdrs.filter((c) => c.gameChanger).length,
        manaCost: cmdrs.map((c) => c.manaCost ?? "").join(""),
      },
      themeLabel: deck.theme ? themeLabel(deck.theme) : undefined,
      pool,
      locked: locked.map((l) => ({ oracleId: l.oracleId, quantity: l.quantity, acquire: (l.acquire as "buy" | "proxy" | null) ?? null })),
      targets: { ...settings.targets, ...(lands ? { lands } : {}) },
      size: 100 - cmdrs.length,
      suggestUnowned: settings.suggestUnowned,
      maxPrice: settings.maxPrice,
      targetBracket: target,
      aesthetic: look ? { label: look.label, strength: look.strength } : undefined,
      avoidCombos: target <= 3 ? comboPairs(spellbookCombos, edh) : undefined,
    });
  let result = build();
  // Unless you set a land count, size the mana base to the curve we built, EDHREC's typical count and the ramp (lands.ts).
  const plan = settings.targets?.lands === undefined ? landPlanFor(result, pool, edh, settings.targets?.ramp ?? DEFAULT_TARGETS.ramp) : undefined;
  if (plan && plan.lands !== result.counts.lands) result = build(plan.lands);
  // A theme card a deck can run any number of (Relentless Rats) gets all your free copies.
  result = fillAnyNumber(result, pool);
  const builtAt = now();
  const lastBuild = buildNote(result, { at: builtAt, plan, commander: cmdrs[0].name, edhrec: edh });

  const synergyOf = new Map(pool.map((c) => [c.oracleId, c.edhrec?.synergy ?? null]));
  const deckOracleId = (id: string) => (id.startsWith("basic:") ? (basicIds.get(id.slice(6)) ?? id) : id);
  // In a deck with a look, a card to buy shows the printing in the look, and a basic your copy in it.
  const pictures = look ? await lookPictures(db, look, result.cards.filter((c) => !lockedIds.has(c.oracleId)), deckOracleId) : new Map<string, string>();
  const fresh = result.cards
    .filter((c) => !lockedIds.has(c.oracleId))
    .map((c) => {
      const oracleId = deckOracleId(c.oracleId);
      return {
        deckId,
        oracleId,
        quantity: c.quantity,
        board: "main",
        role: c.role,
        acquire: c.acquire,
        locked: false,
        addedBy: "builder",
        score: c.score,
        synergy: synergyOf.get(c.oracleId) ?? null,
        reason: c.reason,
        printingId: pictures.get(oracleId) ?? null,
      };
    });
  const wanted = result.contested.map((c) => ({
    deckId,
    oracleId: c.oracleId,
    quantity: 1,
    board: "wanted",
    role: c.role,
    acquire: null,
    locked: false,
    addedBy: "builder",
    score: c.score,
    synergy: synergyOf.get(c.oracleId) ?? null,
    reason: c.reason,
  }));

  const upgrades = result.upgrades.map((c) => ({
    deckId,
    oracleId: c.oracleId,
    quantity: 1,
    board: "upgrade",
    role: c.role,
    acquire: "buy",
    locked: false,
    addedBy: "builder",
    score: c.score,
    synergy: synergyOf.get(c.oracleId) ?? null,
    // Which card it would replace is worked out on the page, job for job (src/lib/deck/upgrade-pairs.ts).
    reason: c.reason,
  }));

  // One batch (a single round trip, all or nothing) rather than a transaction of one trip per statement.
  const rows = [...fresh, ...wanted, ...upgrades];
  await db.batch([
    // Keep locked main cards and the maybeboard; replace the rest.
    db
      .delete(deckCards)
      .where(and(eq(deckCards.deckId, deckId), sql`NOT (${deckCards.board} = 'main' AND ${deckCards.locked} = 1)`, notInArray(deckCards.board, ["maybe", "commander"]))),
    ...chunks(rows, 100).map((part) => db.insert(deckCards).values(part)),
    db.update(decks).set({ updatedAt: builtAt, settings: { ...settings, lastBuild } }).where(eq(decks.id, deckId)),
  ]);
  await placeCopies(db, deckId);
  // The new list's combos, asked for now so the Overview you land on doesn't wait for Spellbook; a
  // two-card combo it finds goes into the build's notes (and the next rebuild leaves it out).
  checkCombosAfterBuild(db, deckId, target, builtAt, async () => {
    const v = await getDeck(db, deckId);
    return v ? deckEntries(v) : undefined;
  });
  return result;
}

/**
 * Pictures for a rebuilt deck with a look: for each card to buy, a printing in the look (English,
 * then cheapest); for each basic land, a copy of yours in the look. Owned cards show the copy placed
 * (deckView), so they need nothing here. Oracle ID -> printing ID.
 */
async function lookPictures(db: Db, look: LookFitter, built: BuildResult["cards"], deckOracleId: (id: string) => string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const buys = built.filter((c) => c.acquire && !c.oracleId.startsWith("basic:")).map((c) => c.oracleId);
  const basics = built.filter((c) => c.oracleId.startsWith("basic:")).map((c) => deckOracleId(c.oracleId));
  if (buys.length) {
    const rows = await db
      .select({ id: printings.id, oracleId: printings.oracleId, lang: printings.lang, looks: printings.looks, illustrationId: printings.illustrationId, price: printings.priceUsd, foil: printings.priceUsdFoil })
      .from(printings)
      .where(inArray(printings.oracleId, buys));
    const best = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      if (look.printing(r) < FITS) continue;
      const had = best.get(r.oracleId);
      const cost = (x: typeof r) => x.price ?? x.foil ?? Infinity;
      if (!had || Number(r.lang === "en") - Number(had.lang === "en") > 0 || (r.lang === had.lang && cost(r) < cost(had))) best.set(r.oracleId, r);
    }
    for (const [oracleId, r] of best) out.set(oracleId, r.id);
  }
  if (basics.length) {
    const own = await ownership(db, basics);
    for (const id of basics) {
      const stack = (own.get(id)?.stacks ?? []).find((s) => look.stack(s.id) >= FITS);
      if (stack) out.set(id, stack.printingId);
    }
  }
  return out;
}

async function basicOracleIds(db: Db): Promise<Map<string, string>> {
  const names = Object.values(BASIC_BY_COLOUR);
  // By normalised name, which is indexed (cards.name isn't, so this read every card on each rebuild).
  const rows = await db
    .select({ oracleId: cards.oracleId, name: cards.name })
    .from(cards)
    .where(and(inArray(cards.normName, names.map(normName)), inArray(cards.name, names), notInArray(cards.layout, NON_DECK_LAYOUTS)));
  const m = new Map<string, string>();
  for (const [col, name] of Object.entries(BASIC_BY_COLOUR)) {
    const r = rows.find((x) => x.name === name);
    if (r) m.set(col, r.oracleId);
  }
  return m;
}

/**
 * Point each owned card in the deck at a collection stack with a free copy, so the same copy is never
 * counted in two decks. Proxies count as owned, but real copies are preferred, then nonfoil, then the
 * stack with most spare copies. Cards whose copies are all used elsewhere are left open. Basics are assumed owned.
 * The commander(s) are placed first: a deck holds its commander's copy like any card in the 99.
 */
export async function placeCopies(db: Db, deckId: number) {
  // Two rounds of reads: the deck with its rows, then what you own of those cards with what other
  // decks hold (each read used to wait for the one before).
  const readRows = () =>
    db
      .select({ dc: deckCards, name: cards.name })
      .from(deckCards)
      .leftJoin(cards, eq(cards.oracleId, deckCards.oracleId))
      .where(and(eq(deckCards.deckId, deckId), inArray(deckCards.board, ["commander", "main"])));
  const [[deck], firstRows] = await db.batch([db.select().from(decks).where(eq(decks.id, deckId)), readRows()]);
  if (!deck) return;
  const commanderRows = firstRows.filter((r) => r.dc.board === "commander").map((r) => r.dc);
  const rows = ((await syncCommanderRows(db, deck, commanderRows)) ? await readRows() : firstRows).sort(
    (a, b) => Number(b.dc.board === "commander") - Number(a.dc.board === "commander"),
  );
  if (!CLAIMING.includes(deck.status)) {
    // Ideas and retired decks hold no copies.
    const held = rows.filter((r) => r.dc.collectionItemId !== null).map((r) => r.dc.id);
    if (held.length) await db.update(deckCards).set({ collectionItemId: null }).where(inArray(deckCards.id, held));
    return;
  }
  const [own, { byStack }] = await Promise.all([
    ownership(
      db,
      rows.map((r) => r.dc.oracleId),
    ),
    placements(db, { excludeDeckId: deckId }),
  ]);
  // A deck with a look takes your copies in the look first (a full-art copy over a plain one).
  const aesthetic = (deck.settings as BuildSettings | null)?.aesthetic;
  const look = hasAesthetic(aesthetic) ? await lookFitter(db, aesthetic, [...own.values()].flatMap((o) => o.stacks)) : undefined;
  const fit = (s: Stack) => (look ? look.stack(s.id) : 0);
  const updates: { id: number; itemId: number | null; acquire: string | null }[] = [];
  for (const { dc, name } of rows) {
    if (name && isBasicLand(name)) {
      if (dc.collectionItemId !== null) updates.push({ id: dc.id, itemId: null, acquire: dc.acquire });
      continue;
    }
    const stacks = (own.get(dc.oracleId)?.stacks ?? [])
      .map((s) => ({ s, free: s.quantity - (byStack.get(s.id) ?? 0) }))
      .filter((x) => x.free >= Math.min(dc.quantity, x.s.quantity) && x.free > 0)
      .sort(
        (a, b) =>
          fit(b.s) - fit(a.s) ||
          Number(a.s.proxy) - Number(b.s.proxy) ||
          Number(a.s.finish !== "nonfoil") - Number(b.s.finish !== "nonfoil") ||
          b.free - a.free,
      );
    const pick = stacks[0];
    const itemId = pick ? pick.s.id : null;
    if (pick) byStack.set(pick.s.id, (byStack.get(pick.s.id) ?? 0) + dc.quantity);
    // A card the builder suggested buying that you now own: it's no longer a "buy".
    const acquire = itemId !== null ? null : dc.acquire;
    if (itemId !== dc.collectionItemId || acquire !== dc.acquire) updates.push({ id: dc.id, itemId, acquire });
  }
  const [first, ...rest] = updates.map((u) => db.update(deckCards).set({ collectionItemId: u.itemId, acquire: u.acquire }).where(eq(deckCards.id, u.id)));
  if (first) await db.batch([first, ...rest]);
}

/**
 * Each commander has a deck_cards row on the "commander" board, so its physical copy can be claimed
 * like the rest of the deck. Adds missing rows and drops ones for a commander the deck no longer has.
 * Returns true when it changed anything.
 */
async function syncCommanderRows(db: Db, deck: Pick<Deck, "id" | "commanderOracleId" | "partnerOracleId">, have: readonly DeckCard[]): Promise<boolean> {
  const want = [deck.commanderOracleId, deck.partnerOracleId].filter((x): x is string => !!x);
  const stale = have.filter((r) => !want.includes(r.oracleId)).map((r) => r.id);
  const missing = want.filter((id) => !have.some((r) => r.oracleId === id));
  const writes = [
    ...(stale.length ? [db.delete(deckCards).where(inArray(deckCards.id, stale))] : []),
    ...(missing.length
      ? [db.insert(deckCards).values(missing.map((oracleId) => ({ deckId: deck.id, oracleId, board: "commander", role: "other", locked: true, addedBy: "user", reason: "Commander" })))]
      : []),
  ];
  const [first, ...rest] = writes;
  if (first) await db.batch([first, ...rest]);
  return writes.length > 0;
}

export async function setDeckStatus(db: Db, deckId: number, status: DeckStatus) {
  await db.update(decks).set({ status, updatedAt: now() }).where(eq(decks.id, deckId));
  await placeCopies(db, deckId);
}

export async function updateDeck(
  db: Db,
  deckId: number,
  patch: Partial<Pick<Deck, "name" | "notes" | "theme" | "folder" | "pinned">> & { status?: DeckStatus; settings?: BuildSettings; kit?: DeckKit },
) {
  const { status, settings, folder, pinned, kit, ...rest } = patch;
  // Filing and pinning are about My decks, not the deck: they don't count as a change to it. Nor
  // does what it's sleeved in.
  const place: Partial<typeof decks.$inferInsert> = {};
  if (folder !== undefined) place.folder = folder?.trim() || null;
  if (pinned !== undefined) place.pinned = pinned;
  const saved = settings || kit ? ((await db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId)))[0]?.settings as BuildSettings | undefined) ?? {} : {};
  if (kit) {
    // The kit lives with the settings; saved alone here so it doesn't move the deck's "Updated" date.
    const next: BuildSettings = { ...saved };
    const clean = kitOf({ kit });
    if (clean) next.kit = clean;
    else delete next.kit;
    place.settings = next;
  }
  if (Object.keys(place).length) await db.update(decks).set(place).where(eq(decks.id, deckId));
  const set: Partial<typeof decks.$inferInsert> = { ...rest };
  if (settings) set.settings = { ...((place.settings as BuildSettings | undefined) ?? saved), ...settings };
  if (Object.keys(set).length) await db.update(decks).set({ ...set, updatedAt: now() }).where(eq(decks.id, deckId));
  if (status) await setDeckStatus(db, deckId, status);
  // A new look changes which of your copies the deck should hold (your full-art one, say).
  else if (settings && "aesthetic" in settings) await placeCopies(db, deckId);
}

/**
 * Copy a deck to try a variant: same commanders, theme, settings, notes and list (locks, roles and
 * buy/proxy marks too). The copy starts as an Idea, so it holds none of your copies and the
 * original keeps everything it has placed.
 */
export async function copyDeck(db: Db, deckId: number, name?: string): Promise<Deck | undefined> {
  const [deck] = await db.select().from(decks).where(eq(decks.id, deckId));
  if (!deck) return undefined;
  const rows = await db
    .select()
    .from(deckCards)
    .where(and(eq(deckCards.deckId, deckId), inArray(deckCards.board, ["main", "maybe", "commander"])));
  const values = rows.map((r) => {
    const row: Partial<typeof r> = { ...r };
    delete row.id;
    return { ...(row as Omit<typeof r, "id">), collectionItemId: null };
  });
  // The new deck and its cards in one batch (all or nothing), so a run cut off can't leave half a copy.
  // The cards take the new deck's id inside the batch: a batch runs as one write transaction, and
  // a new deck gets the highest id, so it's the deck row just written.
  const newId = sql`(SELECT max(${decks.id}) FROM ${decks})`;
  const [[copy]] = await db.batch([
    db
      .insert(decks)
      .values({
        name: name?.trim() || `${deck.name} (copy)`,
        commanderOracleId: deck.commanderOracleId,
        partnerOracleId: deck.partnerOracleId,
        theme: deck.theme,
        colorIdentity: deck.colorIdentity,
        notes: deck.notes,
        status: "idea",
        // The copy isn't sleeved in anything yet.
        settings: withoutKit(deck.settings),
        createdAt: now(),
        updatedAt: now(),
      })
      .returning(),
    ...chunks(values, 100).map((part) => db.insert(deckCards).values(part.map((v) => ({ ...v, deckId: newId })))),
  ]);
  await syncCommanderRows(db, copy, await db.select().from(deckCards).where(and(eq(deckCards.deckId, copy.id), eq(deckCards.board, "commander"))));
  return copy;
}

/** The last deck you deleted, kept so the toast's Undo can bring it back (one at a time, never more). */
const DELETED_KEY = "deck:deleted";
/** How long a deleted deck can be brought back. */
export const UNDO_DELETE_MS = 24 * 60 * 60 * 1000;

type DeletedDeck = { at: string; deck: Deck; cards: DeckCard[]; versions: (typeof deckSnapshots.$inferSelect)[]; games: (typeof games.$inferSelect)[] };

/**
 * Delete a deck with its cards, versions and games. With `keepForUndo`, all of it is first kept in
 * `meta` (gzipped, replacing the deck kept before) so undoDeleteDeck can put it back.
 */
export async function deleteDeck(db: Db, deckId: number, opts: { keepForUndo?: boolean; now?: Date } = {}) {
  let kept: string | undefined;
  if (opts.keepForUndo) {
    const [[deck], cardRows, versions, gameRows] = await db.batch([
      db.select().from(decks).where(eq(decks.id, deckId)),
      db.select().from(deckCards).where(eq(deckCards.deckId, deckId)),
      db.select().from(deckSnapshots).where(eq(deckSnapshots.deckId, deckId)),
      db.select().from(games).where(eq(games.deckId, deckId)),
    ]);
    if (deck) {
      const saved: DeletedDeck = { at: (opts.now ?? new Date()).toISOString(), deck, cards: cardRows, versions, games: gameRows };
      kept = gzipSync(JSON.stringify(saved)).toString("base64");
    }
  }
  await db.transaction(async (tx) => {
    await tx.delete(deckCards).where(eq(deckCards.deckId, deckId));
    await tx.delete(deckSnapshots).where(eq(deckSnapshots.deckId, deckId));
    await tx.delete(games).where(eq(games.deckId, deckId));
    await tx.delete(decks).where(eq(decks.id, deckId));
    if (kept) await tx.insert(meta).values({ key: DELETED_KEY, value: kept }).onConflictDoUpdate({ target: meta.key, set: { value: kept } });
  });
}

/**
 * Bring back the deck deleted last, if it's `deckId` and was deleted within UNDO_DELETE_MS: the deck,
 * its cards, versions and games, as they were. Each card keeps the copy it held where that copy is
 * still free; a copy sold or placed in another deck since stays where it is. False when there's
 * nothing to bring back.
 */
export async function undoDeleteDeck(db: Db, deckId: number, now = new Date()): Promise<boolean> {
  const [[row], [taken]] = await db.batch([
    db.select({ value: meta.value }).from(meta).where(eq(meta.key, DELETED_KEY)),
    db.select({ id: decks.id }).from(decks).where(eq(decks.id, deckId)),
  ]);
  if (!row || taken) return false;
  let saved: DeletedDeck;
  try {
    saved = JSON.parse(gunzipSync(Buffer.from(row.value, "base64")).toString("utf8"));
  } catch {
    return false;
  }
  if (saved.deck?.id !== deckId || now.getTime() - Date.parse(saved.at) > UNDO_DELETE_MS) return false;

  // The copies it held: still there, and not since placed in another deck.
  const held = [...new Set(saved.cards.map((c) => c.collectionItemId).filter((id): id is number => id !== null))];
  const stacks = held.length ? await db.select({ id: collectionItems.id, quantity: collectionItems.quantity }).from(collectionItems).where(inArray(collectionItems.id, held)) : [];
  const { byStack } = held.length ? await placements(db) : { byStack: new Map<number, number>() };
  const free = new Map(stacks.map((s) => [s.id, s.quantity - (byStack.get(s.id) ?? 0)]));
  const cardRows = saved.cards.map((c) => {
    if (c.collectionItemId === null) return c;
    const left = free.get(c.collectionItemId) ?? 0;
    if (left < c.quantity) return { ...c, collectionItemId: null };
    free.set(c.collectionItemId, left - c.quantity);
    return c;
  });
  await db.batch([
    db.insert(decks).values(saved.deck),
    ...chunks(cardRows, 100).map((part) => db.insert(deckCards).values(part)),
    ...chunks(saved.versions, 20).map((part) => db.insert(deckSnapshots).values(part)),
    ...chunks(saved.games, 100).map((part) => db.insert(games).values(part)),
    db.delete(meta).where(eq(meta.key, DELETED_KEY)),
  ]);
  return true;
}

/**
 * Add a card by hand (or move its suggestion row in). Hand-added cards are locked so rebuilding keeps
 * them. Returns the row it went to, the row as it was before (null when it's new) and whether the
 * card was cut, so Undo can put things back.
 */
export async function addDeckCard(
  db: Db,
  deckId: number,
  oracleId: string,
  opts: { board?: "main" | "maybe"; acquire?: "buy" | "proxy" | null } = {},
): Promise<{ rowId: number; before: DeckCard | null; wasCut: boolean }> {
  // One round trip for the card, the deck's row for it, and the deck (for its cut list).
  const [[card], [existing], [deck]] = await db.batch([
    db.select().from(cards).where(eq(cards.oracleId, oracleId)),
    db
      .select()
      .from(deckCards)
      .where(and(eq(deckCards.deckId, deckId), eq(deckCards.oracleId, oracleId), inArray(deckCards.board, ["main", "maybe", "wanted", "upgrade"]))),
    db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId)),
  ]);
  if (!card) throw new NotFoundError("Card not found");
  if (!deck) throw new NotFoundError("Deck not found");
  const board = opts.board ?? "main";
  // A card you made up can't be bought: it goes in as a proxy.
  if (card.custom) opts = { ...opts, acquire: "proxy" };
  const anyNumber = isBasicLand(card.name) || /a deck can have any number of cards named/i.test(card.oracleText);
  // Adding a card you cut lets it back into rebuilds. The row and the deck's time go in one batch.
  const settings = withoutCut(deck.settings, [oracleId]);
  const touch = db.update(decks).set({ updatedAt: now(), ...(settings ? { settings } : {}) }).where(eq(decks.id, deckId));
  let rowId: number;
  if (existing) {
    rowId = existing.id;
    const change =
      existing.board === board && anyNumber
        ? db.update(deckCards).set({ quantity: existing.quantity + 1, locked: true }).where(eq(deckCards.id, existing.id))
        : db.update(deckCards).set({ board, locked: true, addedBy: "user", acquire: opts.acquire ?? existing.acquire }).where(eq(deckCards.id, existing.id));
    await db.batch([change, touch]);
  } else {
    const [[made]] = await db.batch([
      db
        .insert(deckCards)
        .values({
          deckId,
          oracleId,
          quantity: 1,
          board,
          role: primaryRoleOf(card),
          acquire: opts.acquire ?? null,
          locked: true,
          addedBy: "user",
          reason: "Added by you",
        })
        .returning({ id: deckCards.id }),
      touch,
    ]);
    rowId = made.id;
  }
  await placeCopies(db, deckId);
  return { rowId, before: existing ?? null, wasCut: !!settings };
}

export function primaryRoleOf(card: CardRow): string {
  if (/\bLand\b/.test(card.typeLine.split(" // ")[0])) return "land";
  return rolesOf(card)[0] ?? "other";
}

export async function updateDeckCard(
  db: Db,
  deckId: number,
  cardId: number,
  patch: { locked?: boolean; board?: "main" | "maybe"; acquire?: "buy" | "proxy" | null; quantity?: number; roles?: Role[] | null; tags?: string[]; printingId?: string | null },
) {
  const set: Partial<DeckCard> = {};
  if (patch.printingId !== undefined) {
    // Only a printing of this card; a picture changes nothing about where copies come from.
    const [row] = await db.select({ oracleId: deckCards.oracleId }).from(deckCards).where(and(eq(deckCards.id, cardId), eq(deckCards.deckId, deckId)));
    if (!row) return;
    if (patch.printingId) {
      const [p] = await db.select({ oracleId: printings.oracleId }).from(printings).where(eq(printings.id, patch.printingId));
      if (p?.oracleId !== row.oracleId) return;
    }
    await db.update(deckCards).set({ printingId: patch.printingId }).where(eq(deckCards.id, cardId));
    if (Object.keys(patch).length === 1) return;
  }
  if (patch.roles !== undefined || patch.tags !== undefined) {
    // Your own roles and tags are kept through a rebuild, so the card is locked.
    set.locked = true;
    if (patch.tags !== undefined) set.tags = patch.tags.length ? [...new Set(patch.tags.map((t) => t.trim()).filter(Boolean))] : null;
    if (patch.roles !== undefined) {
      set.roles = patch.roles;
      const [found] = await db.select({ card: cards }).from(deckCards).innerJoin(cards, eq(cards.oracleId, deckCards.oracleId)).where(eq(deckCards.id, cardId));
      const card = found?.card;
      // The row's main role (how the Cards tab groups it) follows what you chose, or the automatic one.
      set.role = card ? (cardRoles({ ...card, roleOverride: patch.roles })[0] ?? "other") : "other";
    }
  }
  if (patch.locked !== undefined) set.locked = patch.locked;
  if (patch.board) set.board = patch.board;
  if (patch.acquire !== undefined) set.acquire = patch.acquire;
  if (patch.quantity !== undefined) set.quantity = Math.max(1, patch.quantity);
  // A commander's row only tracks its copy; it can't be moved, unlocked or resized.
  await db.update(deckCards).set(set).where(and(eq(deckCards.id, cardId), eq(deckCards.deckId, deckId), ne(deckCards.board, "commander")));
  // Which copies the deck holds depends on its cards, their counts and boards, and buy/proxy marks;
  // a lock, tags or roles change none of those, so there is nothing to deal again.
  if (patch.board !== undefined || patch.quantity !== undefined || patch.acquire !== undefined) await placeCopies(db, deckId);
}

/** Taking a card out of the main deck or the Maybe list counts as cutting it (basics come and go with the mana base). */
const cutsCard = (row: Pick<DeckCard, "board">, name: string | null) => (row.board === "main" || row.board === "maybe") && !(name && isBasicLand(name));

/** Remove a row. A card you cut stays out of the deck's rebuilds until you add it back (or undo). */
/** `cut: false` (undoing an add) leaves the card out of the cut list, so rebuilds may still pick it. */
export async function removeDeckCard(db: Db, deckId: number, cardId: number, opts: { cut?: boolean } = {}) {
  const [[found], [deck]] = await db.batch([
    db
      .select({ dc: deckCards, name: cards.name })
      .from(deckCards)
      .leftJoin(cards, eq(cards.oracleId, deckCards.oracleId))
      .where(and(eq(deckCards.id, cardId), eq(deckCards.deckId, deckId), ne(deckCards.board, "commander"))),
    db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId)),
  ]);
  if (!found) return undefined;
  const row = found.dc;
  const settings = deck && opts.cut !== false && cutsCard(row, found.name) ? withCut(deck.settings, row.oracleId) : undefined;
  await db.batch([db.delete(deckCards).where(eq(deckCards.id, cardId)), ...(settings ? [db.update(decks).set({ settings }).where(eq(decks.id, deckId))] : [])]);
  return row;
}

/** Let cards you cut back into a deck's rebuilds (you added them some other way: a package, a shared-card move). */
export async function forgetCuts(db: Db, deckId: number, oracleIds: string[]) {
  if (!oracleIds.length) return;
  const [deck] = await db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, deckId));
  const settings = deck ? withoutCut(deck.settings, oracleIds) : undefined;
  if (settings) await db.update(decks).set({ settings }).where(eq(decks.id, deckId));
}

/** Put a removed row back exactly (for undo); the card is no longer cut. */
export async function restoreDeckCard(db: Db, row: DeckCard) {
  const [deck] = await db.select({ settings: decks.settings }).from(decks).where(eq(decks.id, row.deckId));
  if (!deck) throw new NotFoundError("Deck not found");
  const settings = withoutCut(deck.settings, [row.oracleId]);
  await db.batch([db.insert(deckCards).values(row).onConflictDoNothing(), ...(settings ? [db.update(decks).set({ settings }).where(eq(decks.id, row.deckId))] : [])]);
  await placeCopies(db, row.deckId);
}

export type SlotState = "placed" | "free" | "shared" | "other-deck" | "not-owned" | "no-data";

/** The boxes and binders holding a card's copies that no claiming deck has taken, most copies first. */
function freeStacks(stacks: readonly Stack[], taken: ReadonlyMap<number, number>): { location: string; copies: number }[] {
  const by = new Map<string, number>();
  for (const s of stacks) {
    const left = s.quantity - (taken.get(s.id) ?? 0);
    if (left > 0) by.set(s.location, (by.get(s.location) ?? 0) + left);
  }
  return [...by].map(([location, copies]) => ({ location, copies })).sort((a, b) => b.copies - a.copies || a.location.localeCompare(b.location));
}

export type DeckView = NonNullable<Awaited<ReturnType<typeof getDeck>>>;

/** The rows behind the deck page: each card with its card data and the stack its copy comes from. */
/** The printing whose picture you chose for a deck card. */
const shown = alias(printings, "shown");

function deckRowsQuery(db: Db) {
  return db
    .select({
      dc: deckCards,
      card: cards,
      location: collectionItems.location,
      finish: collectionItems.finish,
      proxy: collectionItems.proxy,
      setCode: printings.setCode,
      collectorNumber: printings.collectorNumber,
      placedSmall: printings.imageSmall,
      placedNormal: printings.imageNormal,
      shownSmall: shown.imageSmall,
      shownNormal: shown.imageNormal,
      shownSet: shown.setCode,
      shownNumber: shown.collectorNumber,
    })
    .from(deckCards)
    .leftJoin(cards, eq(cards.oracleId, deckCards.oracleId))
    .leftJoin(collectionItems, eq(collectionItems.id, deckCards.collectionItemId))
    .leftJoin(printings, eq(printings.id, collectionItems.printingId))
    .leftJoin(shown, eq(shown.id, deckCards.printingId));
}

type DeckRowData = Awaited<ReturnType<ReturnType<typeof deckRowsQuery>["where"]>>[number];

/**
 * Everything the deck page needs, for one deck or many, in two rounds of queries however many decks
 * there are (on a hosted database each query is a network round trip; loading decks one by one made
 * Today and Decks wait on dozens of them in a row).
 */
async function deckViews(db: Db, deckIds?: number[], repaired = false) {
  const scope = deckIds ? (deckIds.length ? deckIds : [-1]) : undefined;
  const [deckList, rows, placed] = await Promise.all([
    db
      .select()
      .from(decks)
      .where(scope ? inArray(decks.id, scope) : undefined)
      .orderBy(sql`${decks.updatedAt} DESC`),
    deckRowsQuery(db).where(scope ? inArray(deckCards.deckId, scope) : undefined),
    placementRows(db),
  ]);
  // Decks made before commanders held a copy get their commander rows (and placement) on first view.
  const stale = deckList.filter((deck) => {
    const cmdIds = [deck.commanderOracleId, deck.partnerOracleId].filter(Boolean);
    const cmdRows = rows.filter((r) => r.dc.deckId === deck.id && r.dc.board === "commander");
    return cmdRows.length !== cmdIds.length || cmdRows.some((r) => !cmdIds.includes(r.dc.oracleId));
  });
  if (stale.length && !repaired) {
    for (const d of stale) await placeCopies(db, d.id);
    return deckViews(db, deckIds, true);
  }
  const ids = [...new Set(rows.map((r) => r.dc.oracleId))];
  const commanderIds = [...new Set(deckList.flatMap((d) => [d.commanderOracleId, d.partnerOracleId]).filter((x): x is string => !!x))];
  const [commanderRows, own, demand, pictures] = await Promise.all([
    commanderIds.length ? db.select().from(cards).where(inArray(cards.oracleId, commanderIds)) : Promise.resolve([] as CardRow[]),
    ownership(db, ids),
    wantCounts(db, ids),
    // The deck page shows your own printing of a card the deck hasn't placed a copy of (an idea's);
    // the list of decks doesn't draw card pictures, so it skips this.
    deckIds ? stackPictures(db, ids) : Promise.resolve(new Map() as StackPictures),
  ]);
  // Copies taken by any claiming deck (this one too), so a card's free copies can say which box they're in.
  const taken = tallyPlacements(placed).byStack;
  const rowsByDeck = new Map<number, DeckRowData[]>();
  for (const r of rows) rowsByDeck.set(r.dc.deckId, [...(rowsByDeck.get(r.dc.deckId) ?? []), r]);
  return deckList.map((deck) => {
    const commanders = [deck.commanderOracleId, deck.partnerOracleId]
      .filter((x): x is string => !!x)
      .map((id) => commanderRows.find((r) => r.oracleId === id))
      .filter((x): x is CardRow => !!x);
    return deckView(deck, commanders, rowsByDeck.get(deck.id) ?? [], own, tallyPlacements(placed, deck.id), demand, taken, pictures);
  });
}

type StackPictures = Map<number, { small: string | null; normal: string | null; printing: string }>;

/** The printing (picture and set number) of each collection stack holding one of these cards. */
async function stackPictures(db: Db, oracleIds: string[]): Promise<StackPictures> {
  if (!oracleIds.length) return new Map();
  const rows = await db
    .select({ id: collectionItems.id, small: printings.imageSmall, normal: printings.imageNormal, setCode: printings.setCode, number: printings.collectorNumber })
    .from(collectionItems)
    .innerJoin(printings, eq(printings.id, collectionItems.printingId))
    .where(inArray(collectionItems.oracleId, oracleIds));
  return new Map(rows.map((r) => [r.id, { small: r.small, normal: r.normal, printing: `${r.setCode.toUpperCase()} #${r.number}` }]));
}

/**
 * The copy you'd pull for a card the deck holds no copy of: one no deck has taken, a real card before
 * a proxy, then the biggest stack. Undefined when you own none.
 */
function copyToPull(stacks: readonly Stack[], taken: ReadonlyMap<number, number>, pictures: StackPictures): Stack | undefined {
  const free = (s: Stack) => s.quantity - (taken.get(s.id) ?? 0) > 0;
  return stacks
    .filter((s) => pictures.has(s.id))
    .sort((a, b) => Number(free(b)) - Number(free(a)) || Number(a.proxy) - Number(b.proxy) || b.quantity - a.quantity || a.id - b.id)[0];
}

/**
 * Which picture a deck card shows: the printing you chose for it, else the copy the deck holds, else
 * one of your copies, else the card's usual picture (Scryfall's default printing).
 */
export type PictureFrom = "chosen" | "copy" | "owned" | "usual";

/** One deck's view from its rows. Pure, so a deck reads the same alone (getDeck) or in a list (listDecks). */
function deckView(
  deck: Deck,
  commanders: CardRow[],
  rows: DeckRowData[],
  own: Awaited<ReturnType<typeof ownership>>,
  elsewhere: ReturnType<typeof tallyPlacements>,
  demand: Map<string, number>,
  taken: ReadonlyMap<number, number> = new Map(),
  pictures: StackPictures = new Map(),
) {
  const claiming = CLAIMING.includes(deck.status);
  const list = rows.map(({ dc, card, location, finish, proxy, setCode, collectorNumber, placedSmall, placedNormal, shownSmall, shownNormal, shownSet, shownNumber }) => {
    const o = own.get(dc.oracleId);
    const usedElsewhere = elsewhere.byCard.get(dc.oracleId);
    const basic = card ? isBasicLand(card.name) : dc.oracleId.startsWith("basic:");
    const free = Math.max(0, (o?.owned ?? 0) - (usedElsewhere?.copies ?? 0) - (dc.collectionItemId ? dc.quantity : 0));
    let state: SlotState;
    if (!card && !basic) state = "no-data";
    else if (basic || dc.collectionItemId !== null) state = "placed";
    else if (!o?.owned) state = "not-owned";
    else if (free > 0) state = (demand.get(dc.oracleId) ?? 0) > o.owned ? "shared" : "free";
    else state = "other-deck";
    // The picture of the exact card: the one you chose, else your copy in the deck (your full-art
    // one, say), else for a card the deck holds no copy of yet, one of yours.
    const pull = dc.collectionItemId === null && o ? copyToPull(o.stacks, taken, pictures) : undefined;
    const pulled = pull && pictures.get(pull.id);
    const picture: { from: PictureFrom; small: string | null; normal: string | null; printing: string | null } =
      dc.printingId && (shownSmall || shownNormal)
        ? { from: "chosen", small: shownSmall, normal: shownNormal, printing: shownSet ? `${shownSet.toUpperCase()} #${shownNumber}` : null }
        : placedSmall || placedNormal
          ? { from: "copy", small: placedSmall, normal: placedNormal, printing: setCode ? `${setCode.toUpperCase()} #${collectorNumber}` : null }
          : pulled && (pulled.small || pulled.normal)
            ? { from: "owned", small: pulled.small, normal: pulled.normal, printing: pulled.printing }
            : { from: "usual", small: card?.imageSmall ?? null, normal: card?.imageNormal ?? null, printing: null };
    return {
      id: dc.id,
      oracleId: dc.oracleId,
      name: card?.name ?? BASIC_BY_COLOUR[dc.oracleId.slice(6)] ?? "Unknown card",
      quantity: dc.quantity,
      board: dc.board as "main" | "maybe" | "wanted" | "upgrade" | "commander",
      role: dc.role,
      roleOverride: dc.roles ?? null,
      tags: dc.tags ?? [],
      acquire: dc.acquire as "buy" | "proxy" | null,
      locked: dc.locked,
      addedBy: dc.addedBy,
      score: dc.score,
      synergy: dc.synergy,
      reason: dc.reason,
      typeLine: card?.typeLine ?? "Basic Land",
      manaCost: card?.manaCost ?? null,
      cmc: card?.cmc ?? 0,
      oracleText: card?.oracleText ?? "",
      colorIdentity: card?.colorIdentity ?? "",
      gameChanger: card?.gameChanger ?? false,
      imageSmall: picture.small || card?.imageSmall || null,
      imageNormal: picture.normal || card?.imageNormal || null,
      /** Where the picture comes from (see PictureFrom), and its set and number when it's a known printing. */
      pictureFrom: picture.from,
      picturePrinting: picture.printing,
      /** The printing whose picture you chose, if you did. */
      printingId: dc.printingId ?? null,
      /** A card you made up (no picture; the proxy sheet prints it as text). */
      custom: card?.custom ?? false,
      priceUsd: card?.priceUsd ?? null,
      keywords: card?.keywords ?? [],
      layout: card?.layout ?? "normal",
      cardFaces: card?.cardFaces ?? null,
      basic,
      state,
      owned: o?.owned ?? 0,
      ownedReal: o?.real ?? 0,
      inDecks: usedElsewhere?.decks ?? [],
      free,
      /** Where the copies no deck holds sit, most first ("" is no box yet). Empty for a placed card. */
      freeAt: basic || dc.collectionItemId !== null ? [] : freeStacks(o?.stacks ?? [], taken),
      location: location ?? null,
      placedFinish: finish ?? null,
      placedProxy: proxy ?? false,
      placedPrinting: setCode ? `${setCode.toUpperCase()} #${collectorNumber}` : null,
      placedSet: setCode ?? null,
      placedNumber: collectorNumber ?? null,
    };
  });
  const main = list.filter((c) => c.board === "main");
  const commanderSlots = list.filter((c) => c.board === "commander");
  // An idea holds no copies, so its progress counts the cards you own with a copy free for it.
  const inHand = (c: (typeof main)[number]) => c.state === "placed" || (!claiming && (c.state === "free" || c.state === "shared"));
  const placed = [...commanderSlots, ...main].filter(inHand).reduce((n, c) => n + c.quantity, 0);
  const total = commanders.length + main.reduce((n, c) => n + c.quantity, 0);
  const costToFinish = [...commanderSlots, ...main].filter((c) => c.state === "not-owned").reduce((n, c) => n + (c.priceUsd ?? 0) * c.quantity, 0);
  return {
    deck,
    commanders,
    claiming,
    /** Where each commander's copy comes from (same fields as a card row). */
    commanderSlots,
    cards: list.filter((c) => c.board !== "commander"),
    progress: { placed, total, of: 100 },
    costToFinish: Math.round(costToFinish * 100) / 100,
  };
}

/** Everything the deck page needs. */
export async function getDeck(db: Db, deckId: number) {
  const [v] = await deckViews(db, [deckId]);
  return v;
}

/** A few decks by id, in one go (the game-night pack list): never getDeck in a loop. */
export async function getDecks(db: Db, deckIds: number[]) {
  return deckIds.length ? deckViews(db, deckIds) : [];
}

/** How many claiming decks want each card (as commander, in the 99, or wanted). */
async function wantCounts(db: Db, oracleIds: string[]) {
  if (!oracleIds.length) return new Map<string, number>();
  const rows = await db
    .select({ oracleId: deckCards.oracleId, n: sql<number>`COUNT(DISTINCT ${deckCards.deckId})` })
    .from(deckCards)
    .innerJoin(decks, eq(decks.id, deckCards.deckId))
    .where(and(inArray(decks.status, CLAIMING), inArray(deckCards.board, ["commander", "main", "wanted"]), inArray(deckCards.oracleId, oracleIds)))
    .groupBy(deckCards.oracleId);
  return new Map(rows.map((r) => [r.oracleId, Number(r.n)]));
}

/** Every deck with its progress, newest change first. */
/** The folders My decks uses, A to Z. */
export async function deckFolders(db: Db): Promise<string[]> {
  const rows = await db.selectDistinct({ folder: decks.folder }).from(decks).where(isNotNull(decks.folder));
  return rows.map((r) => r.folder!).sort((a, b) => a.localeCompare(b));
}

export async function listDecks(db: Db) {
  return (await deckViews(db)).map((v) => ({
    ...v.deck,
    commanders: v.commanders.map((c) => ({ oracleId: c.oracleId, name: c.name, imageSmall: c.imageSmall, imageNormal: c.imageNormal })),
    progress: v.progress,
    toAcquire: [...v.commanderSlots, ...v.cards.filter((c) => c.board === "main")].filter((c) => c.state === "not-owned").length,
    costToFinish: v.costToFinish,
  }));
}

/** Can `b` be the second commander beside `a` (a Background only beside a card that chooses one)? */
function goesWith(a: CardRow, b: CardRow): boolean {
  if (a.oracleId === b.oracleId) return false;
  const input = (c: CardRow) => ({ ...c, oracleText: c.oracleText ?? "", cmc: c.cmc ?? 0 });
  if (!b.canBeCommander && pairing(input(b)).kind !== "background") return false;
  return !pairProblem(input(a), input(b));
}

export type ImportDeckResult =
  | { ok: true; deck: Deck; unmatched: string[]; cards: number }
  | {
      ok: false;
      reason: "no-commander";
      /** The list's cards that can lead it, each with the list's cards that could be its second commander (Partner, a Background…). */
      candidates: { oracleId: string; name: string; colorIdentity: string; partners: { oracleId: string; name: string }[] }[];
      unmatched: string[];
    }
  | { ok: false; reason: "empty" };

/**
 * Turn a pasted decklist (Moxfield, Archidekt, MTGO, Arena or plain text) into a deck. Every card
 * is locked so a rebuild keeps the list as you made it; owned cards are placed on your copies. When
 * the list doesn't mark a commander and none is given, returns the legendary cards to pick from.
 */
export async function importDecklist(
  db: Db,
  text: string,
  opts: { commanderOracleId?: string; partnerOracleId?: string; name?: string; theme?: string | null; status?: DeckStatus } = {},
): Promise<ImportDeckResult> {
  const parsed = parseDecklist(text);
  if (!parsed.lines.length) return { ok: false, reason: "empty" };
  const resolved: { line: (typeof parsed.lines)[number]; card: CardRow }[] = [];
  const unmatched: string[] = [];
  for (const line of parsed.lines) {
    const [card] = await cardsByName(db, line.name);
    if (card) resolved.push({ line, card });
    else unmatched.push(line.name);
  }
  let commanders = resolved.filter((r) => r.line.board === "commander").map((r) => r.card);
  if (opts.commanderOracleId) {
    const chosen = resolved.find((r) => r.card.oracleId === opts.commanderOracleId)?.card;
    const [byId] = chosen ? [chosen] : await db.select().from(cards).where(eq(cards.oracleId, opts.commanderOracleId));
    // A second commander picked from the list, when the rules let the two go together.
    const partner = opts.partnerOracleId ? resolved.find((r) => r.card.oracleId === opts.partnerOracleId)?.card : undefined;
    if (byId) commanders = partner && goesWith(byId, partner) ? [byId, partner] : [byId];
  }
  if (!commanders.length) {
    const seen = new Set<string>();
    const unique = resolved.map((r) => r.card).filter((c) => !seen.has(c.oracleId) && seen.add(c.oracleId));
    const candidates = unique
      .filter((c) => c.canBeCommander)
      .map((c) => ({
        oracleId: c.oracleId,
        name: c.name,
        colorIdentity: c.colorIdentity,
        partners: unique.filter((b) => goesWith(c, b)).map((b) => ({ oracleId: b.oracleId, name: b.name })),
      }));
    return { ok: false, reason: "no-commander", candidates, unmatched };
  }
  const deck = await createDeck(db, {
    commanderOracleId: commanders[0].oracleId,
    partnerOracleId: commanders[1]?.oracleId ?? null,
    theme: opts.theme ?? null,
    name: opts.name,
    status: opts.status ?? "idea",
  });
  const commanderIds = new Set(commanders.map((c) => c.oracleId));
  const rows = new Map<string, typeof deckCards.$inferInsert>();
  for (const { line, card } of resolved) {
    if (commanderIds.has(card.oracleId) || line.board === "commander") continue;
    const board = line.board === "main" ? "main" : "maybe";
    const key = `${board}:${card.oracleId}`;
    const existing = rows.get(key);
    if (existing) {
      existing.quantity = (existing.quantity ?? 1) + line.quantity;
      continue;
    }
    rows.set(key, {
      deckId: deck.id,
      oracleId: card.oracleId,
      quantity: line.quantity,
      board,
      role: primaryRoleOf(card),
      // Basics stay unlocked: rebuilding re-splits them by colour around the rest of the list.
      locked: !isBasicLand(card.name),
      addedBy: "import",
      reason: line.board === "companion" ? "Companion (imported)" : line.board === "side" ? "Sideboard (imported)" : "Imported",
    });
  }
  const values = [...rows.values()];
  for (let i = 0; i < values.length; i += 100) await db.insert(deckCards).values(values.slice(i, i + 100));
  await placeCopies(db, deck.id);
  return { ok: true, deck, unmatched, cards: values.filter((v) => v.board === "main").reduce((n, v) => n + (v.quantity ?? 1), 0) };
}
