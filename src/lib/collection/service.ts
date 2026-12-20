import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/db/client";
import { collectionItems, deckCards, wants } from "@/db/schema";
import { matchIdentities, type MatchOptions, type MatchResult } from "@/lib/cards/match";
import { normCondition, normLang, type CardEntry, type Finish } from "@/lib/cards/identity";
import type { Claim } from "@/lib/idempotency";
import { eventsStatement, logEvents, type NewEvent } from "./activity";
import { PLACE_MAX_LENGTH, TAG_MAX_LENGTH, TAGS_PER_STACK } from "./limits";
import { holdersByStack, holdersOfStack, mustRelease, redeal, runBatch, unlinkStatements, type Holder } from "./deck-claims";

/**
 * The app's own collection store. Every way of adding cards (CSV import, typed list,
 * manual add, phone scanner) ends up calling `addCards` or `addPrinting`.
 */

export type CollectionItem = typeof collectionItems.$inferSelect;

/** A card already matched to a Scryfall printing. This is what the scanner sends once it knows the card. */
export type AddPrintingInput = {
  scryfallId: string;
  quantity?: number;
  finish?: Finish;
  lang?: string;
  condition?: string;
  location?: string;
  altered?: boolean;
  signed?: boolean;
  misprint?: boolean;
  proxy?: boolean;
  purchasePrice?: number;
  tags?: string[];
};

export type AddContext = {
  /** Where the card came from: "manual", "scanner", "csv:mythic-tools", "text"... */
  source: string;
  batchId?: number;
  /**
   * An import: what it does to each stack is noted here as it goes, for its Undo, and every stack it
   * writes gets `changes.at` as its updatedAt, so Undo can tell which have changed since.
   */
  changes?: ImportChanges;
  /**
   * Putting copies back (undoing a removal): the want list stays as it is. Any other add takes the
   * copies you get off the want list (see wantsStatements).
   */
  restore?: boolean;
};

/** Copies of a card taken off the want list by an add, for its Undo: how many, and when the card was first wanted. */
export type WantTaken = { oracleId: string; quantity: number; addedAt: string };

/** A stack's fields an import can change (and Undo puts back), with its id. */
export type StackBefore = Pick<CollectionItem, "id" | "oracleId" | "quantity" | "purchasePrice" | "tags" | "printingConfidence" | "matchNote" | "batchId">;

/**
 * What one import did, stack by stack: the stacks it made, how the ones it changed were before, and
 * the whole rows of the ones it removed. Every stack it made or changed was stamped `at`.
 */
export type ImportChanges = { at: string; made: number[]; changed: StackBefore[]; removed: CollectionItem[]; wants?: WantTaken[] };

export const stackBefore = (h: CollectionItem): StackBefore => ({
  id: h.id,
  oracleId: h.oracleId,
  quantity: h.quantity,
  purchasePrice: h.purchasePrice,
  tags: h.tags,
  printingConfidence: h.printingConfidence,
  matchNote: h.matchNote,
  batchId: h.batchId,
});

export type AddResult = {
  added: { index: number; itemId: number; printingId: string; quantity: number; confidence: "exact" | "guessed" }[];
  unmatched: { index: number; reason: string }[];
  /** Cards the add took off the want list (left out when none). */
  wanted?: WantTaken[];
};

/**
 * The want list keeps itself: copies you get of a card you added to the want list come off it (the
 * row goes once you have them all). Only real copies count: a proxy stands in for a card, it isn't
 * the card you wanted. Decks' needs aren't touched here; they follow what you own by themselves.
 *
 * Two statements for any number of cards, sent in the same batch or transaction as the copies (no
 * read first): one removes the wants the copies meet, answering how many each wanted; one lowers the
 * rest by the copies. `taken` turns their answers into what came off, for the add's Undo.
 */
const WANT_CHUNK = 2000;
export function wantsStatements(db: Pick<Db, "all">, copies: Map<string, number>) {
  const list = [...copies].filter(([, n]) => n > 0);
  const out: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < list.length; i += WANT_CHUNK) {
    const v = sql.join(
      list.slice(i, i + WANT_CHUNK).map(([o, n]) => sql`(${o}, ${n})`),
      sql`, `,
    );
    const got = sql`(SELECT v.n FROM v WHERE v.o = wants.oracle_id)`;
    out.push(
      db.all(sql`WITH v(o, n) AS (VALUES ${v}) DELETE FROM wants WHERE oracle_id IN (SELECT o FROM v) AND quantity <= ${got} RETURNING oracle_id, quantity, added_at`),
      db.all(sql`WITH v(o, n) AS (VALUES ${v}) UPDATE wants SET quantity = quantity - ${got} WHERE oracle_id IN (SELECT o FROM v) AND quantity > ${got} RETURNING oracle_id, quantity, added_at`),
    );
  }
  return out;
}

type WantRow = { oracle_id: string; quantity: number; added_at: string };
/** What wantsStatements took off, from their answers (in the same order). */
export function wantsTaken(answers: unknown[], copies: Map<string, number>): WantTaken[] {
  const out: WantTaken[] = [];
  answers.forEach((rows, i) => {
    for (const r of rows as WantRow[])
      out.push({ oracleId: r.oracle_id, quantity: i % 2 === 0 ? Number(r.quantity) : (copies.get(r.oracle_id) ?? 0), addedAt: r.added_at });
  });
  return out;
}

/** Undo of an add: what it took off the want list goes back on (up to 99 a card). */
export function rewantStatements(db: Pick<Db, "insert">, taken: readonly WantTaken[]): BatchItem<"sqlite">[] {
  return taken
    .filter((t) => t.quantity > 0)
    .map((t) =>
      db
        .insert(wants)
        .values({ oracleId: t.oracleId, quantity: Math.min(99, t.quantity), addedAt: t.addedAt })
        .onConflictDoUpdate({ target: wants.oracleId, set: { quantity: sql`min(99, ${wants.quantity} + excluded.quantity)` } }),
    );
}

/** Real (not proxy) copies by card; none for a put-back, which leaves the want list alone. */
function realCopies(stacks: readonly { oracleId: string; quantity?: number; proxy?: boolean }[], ctx: AddContext): Map<string, number> {
  const m = new Map<string, number>();
  if (ctx.restore) return m;
  for (const s of stacks) if (!s.proxy) m.set(s.oracleId, (m.get(s.oracleId) ?? 0) + Math.max(1, Math.floor(s.quantity ?? 1)));
  return m;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Add one stack of a printing. Stacks merge: adding 1 more NM foil copy of a printing
 * you already have (same language, location and flags) bumps its quantity.
 */
async function upsertStack(
  db: Db | Tx,
  input: Required<Pick<AddPrintingInput, "scryfallId">> &
    AddPrintingInput & { oracleId: string; printingConfidence?: "exact" | "guessed"; matchNote?: string },
  ctx: AddContext,
): Promise<{ itemId: number; quantity: number }> {
  const [row] = await upsertStackStatement(db, input, ctx);
  return row;
}

/** upsertStack's statement, to send in a batch: it answers [{ itemId, quantity }]. */
export function upsertStackStatement(
  db: Db | Tx,
  input: Required<Pick<AddPrintingInput, "scryfallId">> &
    AddPrintingInput & { oracleId: string; printingConfidence?: "exact" | "guessed"; matchNote?: string },
  ctx: AddContext,
) {
  const quantity = Math.max(1, Math.floor(input.quantity ?? 1));
  const updatedAt = ctx.changes?.at ?? new Date().toISOString();
  return db
    .insert(collectionItems)
    .values({
      printingId: input.scryfallId,
      oracleId: input.oracleId,
      quantity,
      finish: input.finish ?? "nonfoil",
      condition: normCondition(input.condition),
      lang: normLang(input.lang),
      location: input.location?.trim() ?? "",
      altered: !!input.altered,
      signed: !!input.signed,
      misprint: !!input.misprint,
      proxy: !!input.proxy,
      purchasePrice: input.purchasePrice ?? null,
      tags: cleanTags(input.tags),
      printingConfidence: input.printingConfidence ?? "exact",
      matchNote: input.matchNote ?? "",
      source: ctx.source,
      batchId: ctx.batchId ?? null,
      addedAt: new Date().toISOString(),
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [
        collectionItems.printingId,
        collectionItems.finish,
        collectionItems.lang,
        collectionItems.condition,
        collectionItems.location,
        collectionItems.altered,
        collectionItems.signed,
        collectionItems.misprint,
        collectionItems.proxy,
        collectionItems.source,
      ],
      set: {
        quantity: sql`${collectionItems.quantity} + excluded.quantity`,
        purchasePrice: sql`COALESCE(excluded.purchase_price, ${collectionItems.purchasePrice})`,
        // A stack that already has tags keeps them; one without takes the new copies' tags.
        tags: sql`COALESCE(${collectionItems.tags}, excluded.tags)`,
        // An import marks the stacks it adds to as well as those it makes ("what just came in").
        batchId: sql`COALESCE(excluded.batch_id, ${collectionItems.batchId})`,
        // Once anyone names the exact printing, the stack is no longer a guess.
        printingConfidence: sql`CASE WHEN excluded.printing_confidence = 'exact' THEN 'exact' ELSE ${collectionItems.printingConfidence} END`,
        updatedAt,
      },
    })
    .returning({ itemId: collectionItems.id, quantity: collectionItems.quantity });
}

/** Up to this many stacks are added in one batch (one round trip); more (an import) go in a transaction. */
const BATCH_STACKS = 100;

/**
 * Add cards that need matching first (CSV rows, typed names, scanner guesses).
 * Unmatched entries are returned with a reason and nothing is stored for them.
 */
/** A matched entry, ready to become (or update) a collection stack. */
export type ResolvedStack = Required<Pick<AddPrintingInput, "scryfallId">> &
  AddPrintingInput & { oracleId: string; printingConfidence: "exact" | "guessed"; matchNote: string; quantity: number; finish: Finish };

/** Match entries to printings without writing anything. */
export async function resolveEntries(
  db: Db,
  entries: CardEntry[],
  opts: MatchOptions = {},
): Promise<{ resolved: { index: number; stack: ResolvedStack }[]; unmatched: { index: number; reason: string }[] }> {
  const matches: MatchResult[] = await matchIdentities(
    db,
    entries.map((e) => e.identity),
    { ...opts, finishes: entries.map((e) => e.finish) },
  );
  const resolved: { index: number; stack: ResolvedStack }[] = [];
  const unmatched: { index: number; reason: string }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const m = matches[i];
    const e = entries[i];
    if (!m.ok) {
      unmatched.push({ index: i, reason: m.reason });
      continue;
    }
    if (e.quantity <= 0) continue;
    // Never change the finish the user gave. If this printing isn't made in it, flag the stack instead.
    const finishFits = m.printing.finishes.includes(e.finish);
    const guessed = e.printingConfidence === "guessed" || m.via === "name" || m.via === "name-set" || !finishFits;
    resolved.push({
      index: i,
      stack: {
        scryfallId: m.printing.id,
        oracleId: m.printing.oracleId,
        quantity: e.quantity,
        finish: e.finish,
        printingConfidence: guessed ? "guessed" : "exact",
        matchNote:
          e.matchNote ??
          [m.note, !finishFits ? `${m.printing.setCode.toUpperCase()} #${m.printing.collectorNumber} isn't made in ${e.finish}` : undefined].filter(Boolean).join("; "),
        lang: normLang(e.identity.lang ?? m.printing.lang),
        condition: normCondition(e.condition),
        location: e.location?.trim().slice(0, PLACE_MAX_LENGTH) ?? "",
        altered: !!e.altered,
        signed: !!e.signed,
        misprint: !!e.misprint,
        proxy: !!e.proxy,
        purchasePrice: e.purchasePrice,
        tags: e.tags,
      },
    });
  }
  return { resolved, unmatched };
}

/**
 * Add cards that need matching first (CSV rows, typed names, scanner guesses).
 * Unmatched entries are returned with a reason and nothing is stored for them.
 */
export async function addCards(db: Db, entries: CardEntry[], ctx: AddContext, opts: MatchOptions = {}, claim?: Claim): Promise<AddResult> {
  const { resolved, unmatched } = await resolveEntries(db, entries, opts);
  const result: AddResult = { added: [], unmatched };
  const got = realCopies(
    resolved.map((r) => r.stack),
    ctx,
  );
  const noteWants = (answers: unknown[]) => {
    const taken = wantsTaken(answers, got);
    if (!taken.length) return;
    result.wanted = taken;
    if (ctx.changes) ctx.changes.wants = taken;
  };
  // An import notes how the stacks it adds to were before (the ones it makes are new).
  const had = ctx.changes ? await sourceStacks(db, ctx.source, [...new Set(resolved.map((r) => r.stack.scryfallId))]) : new Map<number, CollectionItem>();
  const noted = new Set<number>();
  const note = (r: (typeof resolved)[number], row: { itemId: number; quantity: number }) => {
    result.added.push({ index: r.index, itemId: row.itemId, printingId: r.stack.scryfallId, quantity: row.quantity, confidence: r.stack.printingConfidence });
    if (ctx.changes && !noted.has(row.itemId)) {
      noted.add(row.itemId);
      const before = had.get(row.itemId);
      if (before) ctx.changes.changed.push(stackBefore(before));
      else ctx.changes.made.push(row.itemId);
    }
  };
  // The activity log: a line per card added by hand or scan, one line for a whole import.
  const copies = resolved.reduce((n, r) => n + Math.max(1, Math.floor(r.stack.quantity ?? 1)), 0);
  const events: NewEvent[] =
    ctx.batchId !== undefined
      ? copies
        ? [{ kind: "import", quantity: copies, detail: sourceLabel(ctx.source) }]
        : []
      : resolved.map((r) => ({ kind: "add" as const, oracleId: r.stack.oracleId, printingId: r.stack.scryfallId, quantity: Math.max(1, Math.floor(r.stack.quantity ?? 1)), detail: sourceLabel(ctx.source) }));

  if (resolved.length <= BATCH_STACKS) {
    // A scan or a typed add: the request key's claim, the stacks and the activity line in one batch
    // (all or nothing, one round trip) instead of a transaction of one trip per statement.
    const claims = claim?.(db) ?? [];
    const logged = eventsStatement(db, events);
    const wanted = wantsStatements(db, got);
    const statements: BatchItem<"sqlite">[] = [...claims, ...resolved.map((r) => upsertStackStatement(db, r.stack, ctx)), ...(logged ? [logged] : []), ...wanted];
    const [first, ...rest] = statements;
    if (first) {
      const out = await db.batch([first, ...rest]);
      resolved.forEach((r, i) => note(r, (out[claims.length + i] as { itemId: number; quantity: number }[])[0]));
      noteWants(out.slice(out.length - wanted.length));
    }
    return result;
  }
  await db.transaction(async (tx) => {
    for (const st of claim?.(tx) ?? []) await st;
    for (const r of resolved) note(r, await upsertStack(tx, r.stack, ctx));
    const answers: unknown[] = [];
    for (const st of wantsStatements(tx, got)) answers.push(await st);
    noteWants(answers);
  });
  await logEvents(db, events);
  return result;
}

/** One source's stacks of these printings, by id. */
async function sourceStacks(db: Db, source: string, printingIds: string[]): Promise<Map<number, CollectionItem>> {
  const out = new Map<number, CollectionItem>();
  for (let i = 0; i < printingIds.length; i += 400) {
    const rows = await db
      .select()
      .from(collectionItems)
      .where(and(eq(collectionItems.source, source), inArray(collectionItems.printingId, printingIds.slice(i, i + 400))));
    for (const r of rows) out.set(r.id, r);
  }
  return out;
}

/** The fields that make two copies the same stack (plus source). */
export function stackKey(s: {
  printingId?: string;
  scryfallId?: string;
  finish?: string;
  lang?: string;
  condition?: string;
  location?: string;
  altered?: boolean;
  signed?: boolean;
  misprint?: boolean;
  proxy?: boolean;
}): string {
  return [s.printingId ?? s.scryfallId, s.finish ?? "nonfoil", s.lang ?? "en", s.condition ?? "", s.location ?? "", +!!s.altered, +!!s.signed, +!!s.misprint, +!!s.proxy].join("|");
}

export type SyncDiff = {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  /** Copies, not stacks. */
  copiesBefore: number;
  copiesAfter: number;
  /** Copies the update takes out of the collection (stacks removed, and counts lowered). */
  copiesRemoved?: number;
  /** Decks that lost copies of stacks the update removed or counted down (they were dealt again). */
  decks?: number[];
};

/**
 * Make one source's stacks match a fresh export: update quantities, add new stacks, remove gone
 * ones. Unchanged stacks keep their IDs, so decks that use them aren't disturbed.
 *
 * Stacks are matched on everything but location first. Where a card differs only in where it's
 * kept (you moved it in the app, or the export names the place differently), the app's place wins
 * and the stack stays as it is; only the count follows the file. When the count drops, copies come
 * off stacks no deck is using first.
 */
export async function syncSource(
  db: Db,
  source: string,
  stacks: ResolvedStack[],
  ctx: AddContext,
  opts: { dryRun?: boolean } = {},
): Promise<SyncDiff> {
  // Merge duplicate rows in the file into one stack each.
  const wanted = new Map<string, ResolvedStack>();
  for (const st of stacks) {
    const k = stackKey(st);
    const prev = wanted.get(k);
    if (prev) prev.quantity += st.quantity;
    else wanted.set(k, { ...st });
  }
  const existing = await db.select().from(collectionItems).where(eq(collectionItems.source, source));
  const holders = existing.length ? await holdersByStack(db) : new Map<number, Holder[]>();
  const claims = new Map([...holders].map(([id, hs]) => [id, hs.reduce((n, h) => n + h.quantity, 0)]));

  type Item = (typeof existing)[number];
  type Plan =
    | { op: "add"; w: ResolvedStack }
    | { op: "remove"; h: Item }
    | { op: "set"; h: Item; quantity: number; w?: ResolvedStack }
    | { op: "keep"; h: Item; w: ResolvedStack };
  const plan: Plan[] = [];
  const placeless = (x: Parameters<typeof stackKey>[0]) => stackKey({ ...x, location: "" });

  // Group the file's stacks and ours by everything but place.
  const groups = new Map<string, { w: ResolvedStack[]; h: Item[] }>();
  const group = (k: string) => groups.get(k) ?? groups.set(k, { w: [], h: [] }).get(k)!;
  for (const w of wanted.values()) group(placeless(w)).w.push(w);
  for (const h of existing) group(placeless(h)).h.push(h);
  const pair = (h: Item, w: ResolvedStack): Plan => (h.quantity === w.quantity ? { op: "keep", h, w } : { op: "set", h, quantity: w.quantity, w });

  for (const g of groups.values()) {
    if (!g.w.length) {
      for (const h of g.h) plan.push({ op: "remove", h });
      continue;
    }
    if (!g.h.length) {
      for (const w of g.w) plan.push({ op: "add", w });
      continue;
    }
    if (g.w.length > 1) {
      // The file keeps this card in several places: same place first, then the rest in order.
      const hs = [...g.h];
      const ws: ResolvedStack[] = [];
      for (const w of g.w) {
        const i = hs.findIndex((h) => h.location === (w.location?.trim() ?? ""));
        if (i >= 0) plan.push(pair(hs.splice(i, 1)[0], w));
        else ws.push(w);
      }
      ws.forEach((w, i) => (hs[i] ? plan.push(pair(hs[i], w)) : plan.push({ op: "add", w })));
      for (const h of hs.slice(ws.length)) plan.push({ op: "remove", h });
      continue;
    }
    // One stack in the file; the app may keep it somewhere else, or split across places. Only the
    // total has to match: extra copies go to the stack in the file's place (else the least used),
    // and copies come off the stacks decks use least.
    const w = g.w[0];
    let delta = w.quantity - g.h.reduce((n, h) => n + h.quantity, 0);
    const order = [...g.h].sort((x, y) => (claims.get(x.id) ?? 0) - (claims.get(y.id) ?? 0) || y.quantity - x.quantity);
    const home = g.h.find((h) => h.location === (w.location?.trim() ?? "")) ?? order[0];
    for (const h of order) {
      if (delta > 0 && h === home) {
        plan.push({ op: "set", h, quantity: h.quantity + delta, w });
        delta = 0;
      } else if (delta < 0) {
        const take = Math.min(h.quantity, -delta);
        delta += take;
        plan.push(take === h.quantity ? { op: "remove", h } : { op: "set", h, quantity: h.quantity - take, w });
      } else plan.push({ op: "keep", h, w });
    }
  }

  const diff: SyncDiff = {
    added: plan.filter((p) => p.op === "add").length,
    removed: plan.filter((p) => p.op === "remove").length,
    changed: plan.filter((p) => p.op === "set").length,
    unchanged: plan.filter((p) => p.op === "keep").length,
    copiesBefore: existing.reduce((n, e) => n + e.quantity, 0),
    copiesAfter: [...wanted.values()].reduce((n, w) => n + w.quantity, 0),
    copiesRemoved: plan.reduce((n, p) => n + (p.op === "remove" ? p.h.quantity : p.op === "set" ? Math.max(0, p.h.quantity - p.quantity) : 0), 0),
  };
  if (opts.dryRun) return diff;
  // Copies the update brings in (new stacks, and counts going up) come off the want list.
  const gained = realCopies(
    plan.flatMap((p) =>
      p.op === "add" ? [{ oracleId: p.w.oracleId, quantity: p.w.quantity, proxy: p.w.proxy }] : p.op === "set" && p.quantity > p.h.quantity ? [{ oracleId: p.h.oracleId, quantity: p.quantity - p.h.quantity, proxy: p.h.proxy }] : [],
    ),
    ctx,
  );

  const net = diff.copiesAfter - diff.copiesBefore;
  await logEvents(db, [{ kind: "import", quantity: net, detail: `${sourceLabel(source)}, synced: ${diff.added} new, ${diff.changed} changed, ${diff.removed} gone` }]);

  // Decks holding copies of a stack that goes, or shrinks below what they hold, let go of it here
  // and are dealt again after (another free copy, or the card shows as missing).
  const release: Holder[] = [];
  for (const p of plan) {
    if (p.op === "remove") release.push(...mustRelease(holders.get(p.h.id) ?? [], 0));
    else if (p.op === "set") release.push(...mustRelease(holders.get(p.h.id) ?? [], p.quantity));
  }

  const changes = ctx.changes;
  await db.transaction(async (tx) => {
    for (const st of unlinkStatements(
      tx,
      release.map((h) => h.id),
    ))
      await st;
    for (const p of plan) {
      if (p.op === "add") {
        const row = await upsertStack(tx, p.w, ctx);
        changes?.made.push(row.itemId);
      } else if (p.op === "remove") {
        await tx.delete(collectionItems).where(eq(collectionItems.id, p.h.id));
        changes?.removed.push(p.h);
      } else {
        const w = p.w;
        const quantity = p.op === "set" ? p.quantity : p.h.quantity;
        if (p.op === "keep" && (!w || (w.printingConfidence === p.h.printingConfidence && w.matchNote === p.h.matchNote))) continue;
        await tx
          .update(collectionItems)
          .set({
            quantity,
            ...(w ? { printingConfidence: w.printingConfidence ?? p.h.printingConfidence, matchNote: w.matchNote ?? p.h.matchNote } : {}),
            batchId: ctx.batchId ?? p.h.batchId,
            ...(changes ? { updatedAt: changes.at } : {}),
          })
          .where(eq(collectionItems.id, p.h.id));
        changes?.changed.push(stackBefore(p.h));
      }
    }
    const answers: unknown[] = [];
    for (const st of wantsStatements(tx, gained)) answers.push(await st);
    const taken = wantsTaken(answers, gained);
    if (changes && taken.length) changes.wants = taken;
  });
  const decks = [...new Set(release.map((h) => h.deckId))];
  await redeal(db, decks);
  return decks.length ? { ...diff, decks } : diff;
}

/**
 * Add a card you already know the printing of, e.g. from the scanner after the user confirms it.
 * Fetches the printing from Scryfall if it isn't in the local data yet.
 */
export async function addPrinting(db: Db, input: AddPrintingInput, ctx: AddContext) {
  const res = await addCards(
    db,
    [
      {
        identity: { scryfallId: input.scryfallId, lang: input.lang },
        quantity: input.quantity ?? 1,
        finish: input.finish ?? "nonfoil",
        condition: input.condition,
        location: input.location,
        altered: input.altered,
        signed: input.signed,
        misprint: input.misprint,
        proxy: input.proxy,
        purchasePrice: input.purchasePrice,
        tags: input.tags,
      },
    ],
    ctx,
  );
  if (res.unmatched.length) throw new Error(res.unmatched[0].reason);
  return res.added[0];
}

/**
 * A stack and the deck cards holding copies from it, in one round trip. `write` changes the stack;
 * deck cards that no longer fit in what's left let go in the same batch, and their decks are dealt
 * again (another free copy, or the card shows as missing). Returns the stack as it was (undefined
 * when there's no such stack) and the decks that lost a copy.
 */
async function changeStack(
  db: Db,
  itemId: number,
  plan: (before: CollectionItem) => { left: number; write: BatchItem<"sqlite"> } | undefined,
  claim?: Claim,
): Promise<{ before?: CollectionItem; decks: number[] }> {
  const [[before], holders] = await db.batch([db.select().from(collectionItems).where(eq(collectionItems.id, itemId)), holdersOfStack(db, itemId)]);
  if (!before) return { decks: [] };
  const step = plan(before);
  if (!step) return { before, decks: [] };
  const release = mustRelease(holders, step.left);
  await runBatch(db, [
    step.write,
    ...unlinkStatements(
      db,
      release.map((h) => h.id),
    ),
    ...(claim?.(db) ?? []),
  ]);
  const decks = [...new Set(release.map((h) => h.deckId))];
  await redeal(db, decks);
  return { before, decks };
}

/** Set a stack's quantity; 0 removes it. Returns the decks that lost a copy (they're dealt again). */
export async function setQuantity(db: Db, itemId: number, quantity: number, claim?: Claim): Promise<number[]> {
  if (quantity <= 0) return removeItem(db, itemId, claim);
  const n = Math.floor(quantity);
  const { before, decks } = await changeStack(
    db,
    itemId,
    (b) => (n === b.quantity ? undefined : { left: n, write: db.update(collectionItems).set({ quantity: n }).where(eq(collectionItems.id, itemId)) }),
    claim,
  );
  if (before && n !== before.quantity) await logEvents(db, [{ kind: "count", oracleId: before.oracleId, printingId: before.printingId, quantity: n - before.quantity, detail: before.location }]);
  return decks;
}

/**
 * Sell copies of a stack: they leave the collection (as Remove does), and the sale is logged with
 * what each fetched, in US dollars, for the sold-cards total. Returns how many were sold.
 */
export async function sellItem(db: Db, itemId: number, count: number, priceUsd: number | null, note = "", claim?: Claim): Promise<number> {
  let n = 0;
  const { before: item } = await changeStack(
    db,
    itemId,
    (b) => {
      n = Math.min(b.quantity, Math.max(1, Math.floor(count)));
      const write =
        n === b.quantity ? db.delete(collectionItems).where(eq(collectionItems.id, itemId)) : db.update(collectionItems).set({ quantity: b.quantity - n }).where(eq(collectionItems.id, itemId));
      return { left: b.quantity - n, write };
    },
    claim,
  );
  if (!item) return 0;
  await logEvents(db, [{ kind: "sold", oracleId: item.oracleId, printingId: item.printingId, quantity: -n, priceUsd: priceUsd == null ? null : Math.round(priceUsd * 100) / 100, detail: note.trim().slice(0, 200) }]);
  return n;
}

/** Tags as a stack keeps them: trimmed, no repeats, at most 12; null for none. */
export function cleanTags(tags: readonly string[] | null | undefined): string[] | null {
  const clean = [...new Set((tags ?? []).map((t) => t.trim().slice(0, TAG_MAX_LENGTH)).filter(Boolean))].slice(0, TAGS_PER_STACK);
  return clean.length ? clean : null;
}

/** Set (or clear) a stack's tags: trimmed, no repeats, at most 12. */
export async function setItemTags(db: Db, itemId: number, tags: string[], claim?: Claim) {
  await runBatch(db, [db.update(collectionItems).set({ tags: cleanTags(tags) }).where(eq(collectionItems.id, itemId)), ...(claim?.(db) ?? [])]);
}

/** Set (or forget) what each copy of a stack cost, in US dollars. */
export async function setPurchasePrice(db: Db, itemId: number, usd: number | null, claim?: Claim) {
  await runBatch(db, [db.update(collectionItems).set({ purchasePrice: usd == null ? null : Math.round(usd * 100) / 100 }).where(eq(collectionItems.id, itemId)), ...(claim?.(db) ?? [])]);
}

/**
 * Move copies of a stack to another location (box, binder, or "" for none). Moves the whole stack
 * unless `quantity` says fewer. Copies merge into an identical stack already at that location.
 * Decks keep their copies: a deck card pointing at the old stack follows the copies it needs.
 * Returns the stack the copies are now in.
 */
export async function moveItem(db: Db, itemId: number, location: string, quantity?: number, claim?: Claim): Promise<number | undefined> {
  return (await moveCopies(db, itemId, location, quantity, claim))?.to;
}

/**
 * moveItem, also saying when the copies joined a stack already there and that stack's updatedAt
 * before they did (`joined`), so the device that moved them can tell its own change from another
 * device's (src/lib/offline/collection-outbox.ts, advance).
 */
export async function moveCopies(db: Db, itemId: number, location: string, quantity?: number, claim?: Claim): Promise<{ to: number; joined?: string | null } | undefined> {
  const src = await getItem(db, itemId);
  if (!src) return undefined;
  const to = location.trim();
  if (to === src.location) return { to: src.id };
  const n = Math.min(src.quantity, Math.max(1, Math.floor(quantity ?? src.quantity)));
  await logEvents(db, [{ kind: "move", oracleId: src.oracleId, printingId: src.printingId, quantity: n, detail: `${src.location || "No box"} → ${to || "No box"}` }]);
  return db.transaction(async (tx) => {
    for (const st of claim?.(tx) ?? []) await st;
    const [target] = await tx
      .select()
      .from(collectionItems)
      .where(
        and(
          eq(collectionItems.printingId, src.printingId),
          eq(collectionItems.finish, src.finish),
          eq(collectionItems.lang, src.lang),
          eq(collectionItems.condition, src.condition),
          eq(collectionItems.location, to),
          eq(collectionItems.altered, src.altered),
          eq(collectionItems.signed, src.signed),
          eq(collectionItems.misprint, src.misprint),
          eq(collectionItems.proxy, src.proxy),
          eq(collectionItems.source, src.source),
          ne(collectionItems.id, src.id),
        ),
      );
    if (!target && n === src.quantity) {
      await tx.update(collectionItems).set({ location: to }).where(eq(collectionItems.id, src.id));
      return { to: src.id };
    }
    let destId: number;
    if (target) {
      await tx.update(collectionItems).set({ quantity: target.quantity + n }).where(eq(collectionItems.id, target.id));
      destId = target.id;
    } else {
      const { id: _id, updatedAt: _at, ...rest } = src;
      void _id;
      void _at;
      const [row] = await tx.insert(collectionItems).values({ ...rest, location: to, quantity: n }).returning({ id: collectionItems.id });
      destId = row.id;
    }
    const left = src.quantity - n;
    // Deck cards using the old stack: keep as many there as it still has copies, move the rest along.
    const users = await tx.select().from(deckCards).where(eq(deckCards.collectionItemId, src.id));
    let kept = 0;
    for (const u of users) {
      if (kept + u.quantity <= left) kept += u.quantity;
      else await tx.update(deckCards).set({ collectionItemId: destId }).where(eq(deckCards.id, u.id));
    }
    if (left === 0) await tx.delete(collectionItems).where(eq(collectionItems.id, src.id));
    else await tx.update(collectionItems).set({ quantity: left }).where(eq(collectionItems.id, src.id));
    return target ? { to: destId, joined: target.updatedAt ?? null } : { to: destId };
  });
}

/** Remove a whole stack. Decks that held copies from it are dealt again; returns those decks. */
export async function removeItem(db: Db, itemId: number, claim?: Claim): Promise<number[]> {
  const { before, decks } = await changeStack(db, itemId, () => ({ left: 0, write: db.delete(collectionItems).where(eq(collectionItems.id, itemId)) }), claim);
  if (before) await logEvents(db, [{ kind: "remove", oracleId: before.oracleId, printingId: before.printingId, quantity: -before.quantity, detail: before.location }]);
  return decks;
}

/** Copies owned of a card across all printings, finishes and locations. */
export async function ownedCount(db: Db, oracleId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COALESCE(SUM(${collectionItems.quantity}), 0)` })
    .from(collectionItems)
    .where(eq(collectionItems.oracleId, oracleId));
  return Number(row?.n ?? 0);
}

export async function getItem(db: Db, itemId: number): Promise<CollectionItem | undefined> {
  const [row] = await db.select().from(collectionItems).where(and(eq(collectionItems.id, itemId)));
  return row;
}

/** "csv:mythic-tools" -> "Mythic Tools", "scanner" -> "Scanner", "manual" -> "By hand". */
export function sourceLabel(source: string): string {
  if (source === "manual") return "By hand";
  if (source === "scanner") return "Scanner";
  const name = source.replace(/^csv:/, "").replace(/[-_]/g, " ");
  return name.replace(/\b\w/g, (c) => c.toUpperCase());
}
