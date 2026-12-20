import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/db/client";
import { cards, collectionEvents, collectionItems, importBatches, unmatchedRows } from "@/db/schema";
import { parseCollectionCsv, SOURCE_LABELS, type CsvSource } from "@/lib/ingest/csv";
import { looksLikeCsv, parseCardList } from "@/lib/ingest/text";
import type { CardEntry } from "@/lib/cards/identity";
import { logEvents } from "./activity";
import { PLACE_MAX_LENGTH } from "./limits";
import { holdersByStack, mustRelease, redeal, runBatch, unlinkStatements, type Holder } from "./deck-claims";
import { addCards, resolveEntries, rewantStatements, stackKey, syncSource, type CollectionItem, type ImportChanges, type StackBefore, type SyncDiff } from "./service";

export type ImportMode =
  /** Add to what's already there. */
  | "add"
  /**
   * Make the cards from this app match the file: new stacks added, gone ones removed, quantities
   * updated. Cards from other apps, the scanner, or added by hand aren't touched.
   * ("replace-source" is the old name.)
   */
  | "update"
  | "replace-source";

export type ImportInput = {
  text: string;
  filename?: string;
  mode?: ImportMode;
  /** Override auto-detection. */
  source?: CsvSource | "text";
  online?: boolean;
  /**
   * "Put these in": the box or binder for rows whose file gives no place. Rows with a place keep
   * it. On an update, cards you already have keep the place they have in the app (see syncSource).
   */
  place?: string;
};

export type ImportSummary = {
  batchId: number;
  source: string;
  sourceLabel: string;
  rows: number;
  matched: number;
  unmatched: number;
  skipped: number;
  copies: number;
  errors: string[];
  diff?: SyncDiff;
};

/** What an import did, stored on its batch so the review page can show it later on any device. */
export type ImportResult = {
  rows: number;
  matched: number;
  unmatched: number;
  skipped: number;
  /** Copies in the matched rows. */
  copies: number;
  /** Matched rows whose printing the file named exactly, and ones where it was a guess. */
  exact: number;
  guessed: number;
  /** For Update: stacks added, changed, removed and unchanged, and the source's copies before and after. */
  diff?: SyncDiff;
  errors: string[];
  /** "Put these in": where the rows without a place went, and how many copies those rows held. */
  place?: { name: string; copies: number };
  /** Once undone: how many changes Undo reversed, and the cards it left as they were (changed since). */
  undo?: { undone: number; kept: number; names: string[] };
};

type Parsed = {
  source: string;
  sourceLabel: string;
  rows: { rowNumber: number; entry: CardEntry; raw: Record<string, string> }[];
  skipped: number;
  errors: string[];
};

function parseInput(input: Pick<ImportInput, "text" | "source">): Parsed {
  const isCsv = input.source ? input.source !== "text" : looksLikeCsv(input.text);
  if (isCsv) {
    const parsed = parseCollectionCsv(input.text, input.source && input.source !== "text" ? input.source : undefined);
    return {
      source: `csv:${parsed.source}`,
      sourceLabel: SOURCE_LABELS[parsed.source],
      rows: parsed.rows,
      skipped: parsed.skipped.length,
      errors: parsed.errors,
    };
  }
  const parsed = parseCardList(input.text);
  return {
    source: "text",
    sourceLabel: "Card list",
    rows: parsed.rows.map((r) => ({ rowNumber: r.lineNumber, entry: r.entry, raw: { line: r.raw } })),
    skipped: parsed.skipped.length,
    errors: parsed.skipped.slice(0, 5).map((s) => `Line ${s.lineNumber}: couldn't read "${s.raw.trim()}"`),
  };
}

export type ImportPreview = {
  source: string;
  sourceLabel: string;
  rows: number;
  copies: number;
  skipped: number;
  errors: string[];
  sample: { rowNumber: number; quantity: number; name?: string; set?: string; number?: string; finish: string; lang?: string }[];
  /** Copies currently in the collection from earlier imports of this source. */
  existingFromSource: number;
  /** What "update" would change (only computed when there's an earlier import of this source). */
  diff?: SyncDiff;
  /**
   * The mode the form should start on: "update" when this app was imported before, unless the file
   * looks like only part of what you have from it (see looksPartial).
   */
  suggestedMode: "add" | "update";
  /** Updating from this file would take out a large share of the cards from this app (looksPartial). */
  partial: boolean;
  /** Mythic Tools container types/names in the file, e.g. [{ type: "list", name: "bulk", copies: 115 }]. */
  containers: { type: string; name: string; copies: number }[];
  /** Copies in rows that name no box or binder, which "Put these in" would place. */
  placeless: number;
};

/** Parse without writing anything, so the user can check the file before importing. */
export async function previewImport(db: Db, input: Pick<ImportInput, "text" | "source">): Promise<ImportPreview> {
  const p = parseInput(input);
  const [existing] = await db
    .select({ n: sql<number>`COALESCE(SUM(${collectionItems.quantity}), 0)` })
    .from(collectionItems)
    .where(eq(collectionItems.source, p.source));
  const diff = Number(existing?.n ?? 0) > 0 ? await dryRunUpdate(db, p) : undefined;
  const partial = !!diff && looksPartial(diff);
  return {
    source: p.source,
    sourceLabel: p.sourceLabel,
    rows: p.rows.length,
    copies: p.rows.reduce((n, r) => n + r.entry.quantity, 0),
    skipped: p.skipped,
    errors: p.errors,
    sample: p.rows.slice(0, 8).map((r) => ({
      rowNumber: r.rowNumber,
      quantity: r.entry.quantity,
      name: r.entry.identity.name,
      set: r.entry.identity.setCode ?? r.entry.identity.setName,
      number: r.entry.identity.collectorNumber,
      finish: r.entry.finish,
      lang: r.entry.identity.lang,
    })),
    existingFromSource: Number(existing?.n ?? 0),
    diff,
    suggestedMode: diff && !partial ? "update" : "add",
    partial,
    containers: containersOf(p),
    placeless: p.rows.reduce((n, r) => n + (hasPlace(r.entry) ? 0 : r.entry.quantity), 0),
  };
}

const hasPlace = (e: CardEntry) => !!e.location?.trim();

/**
 * "Put these in": rows whose file names no place get `place`; rows with one keep theirs. Returns
 * the rows to import and how many copies took the place.
 */
export function withPlace<R extends { entry: CardEntry }>(rows: R[], place: string | undefined): { rows: R[]; placed: number } {
  const to = place?.trim().slice(0, PLACE_MAX_LENGTH);
  if (!to) return { rows, placed: 0 };
  let placed = 0;
  const out = rows.map((r) => {
    if (hasPlace(r.entry)) return r;
    placed += r.entry.quantity;
    return { ...r, entry: { ...r.entry, location: to } };
  });
  return { rows: out, placed };
}

/**
 * Does this file look like only part of what you have from the app (a "new purchases" export, one
 * binder, a few rows), rather than all of it? Then "Update what you have" would remove the rest, so
 * the form starts on "Add on top" and says so. The rule: updating would take out more than a quarter
 * of the copies you have from the app, and either at least 10 copies or more copies than the file
 * keeps. A full re-export that drops the few cards you sold or traded stays an update.
 */
export function looksPartial(diff: Pick<SyncDiff, "copiesBefore" | "copiesAfter" | "copiesRemoved">): boolean {
  const gone = diff.copiesRemoved ?? Math.max(0, diff.copiesBefore - diff.copiesAfter);
  return gone * 4 > diff.copiesBefore && (gone >= 10 || gone > diff.copiesAfter);
}

function containersOf(p: Parsed): ImportPreview["containers"] {
  const m = new Map<string, { type: string; name: string; copies: number }>();
  for (const r of p.rows) {
    const type = r.raw["Container Type"]?.trim();
    const name = r.raw["Container Name"]?.trim();
    if (!type && !name) continue;
    const k = `${type}|${name}`;
    const c = m.get(k) ?? { type: type ?? "", name: name ?? "", copies: 0 };
    c.copies += r.entry.quantity;
    m.set(k, c);
  }
  return [...m.values()].sort((a, b) => b.copies - a.copies);
}

async function dryRunUpdate(db: Db, p: Parsed): Promise<SyncDiff> {
  const { resolved } = await resolveEntries(
    db,
    p.rows.map((r) => r.entry),
    { online: false },
  );
  return syncSource(db, p.source, resolved.map((r) => r.stack), { source: p.source }, { dryRun: true });
}

export async function importCollection(db: Db, input: ImportInput): Promise<ImportSummary> {
  const mode = input.mode === "replace-source" ? "update" : (input.mode ?? "add");
  const parsed = parseInput(input);
  const { source, sourceLabel, skipped, errors } = parsed;
  const { rows } = withPlace(parsed.rows, input.place);
  const place = input.place?.trim().slice(0, PLACE_MAX_LENGTH);

  const at = new Date().toISOString();
  const [batch] = await db
    .insert(importBatches)
    .values({ source, filename: input.filename ?? null, createdAt: at, mode, rowCount: rows.length })
    .returning({ id: importBatches.id });

  // What the import does to each stack is noted as it goes, for Undo (see undoImport).
  const changes: ImportChanges = { at, made: [], changed: [], removed: [] };
  const ctx = { source, batchId: batch.id, changes };
  let matchedIdx: number[];
  let guessedCount = 0;
  let unmatched: { index: number; reason: string }[];
  let diff: SyncDiff | undefined;
  if (mode === "update") {
    const r = await resolveEntries(
      db,
      rows.map((x) => x.entry),
      { online: input.online },
    );
    diff = await syncSource(db, source, r.resolved.map((x) => x.stack), ctx);
    matchedIdx = r.resolved.map((x) => x.index);
    guessedCount = r.resolved.filter((x) => x.stack.printingConfidence === "guessed").length;
    unmatched = r.unmatched;
  } else {
    const r = await addCards(
      db,
      rows.map((x) => x.entry),
      ctx,
      { online: input.online },
    );
    matchedIdx = r.added.map((a) => a.index);
    guessedCount = r.added.filter((a) => a.confidence === "guessed").length;
    unmatched = r.unmatched;
  }

  const copies = matchedIdx.reduce((n, i) => n + rows[i].entry.quantity, 0);
  // Copies that went in "Put these in". Adding, that's every matched row the file gave no place.
  // Updating, cards you have keep their place, so it's the copies the update made there.
  const placed = !place ? 0 : mode === "update" ? await copiesMadeIn(db, changes.made, place) : matchedIdx.reduce((n, i) => n + (hasPlace(parsed.rows[i].entry) ? 0 : rows[i].entry.quantity), 0);
  const result: ImportResult = {
    rows: rows.length,
    matched: matchedIdx.length,
    unmatched: unmatched.length,
    skipped,
    copies,
    exact: matchedIdx.length - guessedCount,
    guessed: guessedCount,
    diff,
    errors,
    ...(place && placed ? { place: { name: place, copies: placed } } : {}),
  };
  await db
    .update(importBatches)
    .set({ matchedCount: matchedIdx.length, unmatchedCount: unmatched.length, result, changes })
    .where(eq(importBatches.id, batch.id));

  if (unmatched.length) {
    const values = unmatched.map((u) => {
      const r = rows[u.index];
      return {
        batchId: batch.id,
        rowNumber: r.rowNumber,
        name: r.entry.identity.name ?? null,
        setCode: r.entry.identity.setCode ?? r.entry.identity.setName ?? null,
        collectorNumber: r.entry.identity.collectorNumber ?? null,
        quantity: r.entry.quantity,
        reason: u.reason,
        raw: r.raw,
      };
    });
    for (let i = 0; i < values.length; i += 200) await db.insert(unmatchedRows).values(values.slice(i, i + 200));
  }

  return {
    batchId: batch.id,
    source,
    sourceLabel,
    rows: rows.length,
    matched: matchedIdx.length,
    unmatched: unmatched.length,
    skipped,
    copies,
    errors,
    diff,
  };
}

/** Copies in these new stacks that are in `place`. */
async function copiesMadeIn(db: Db, ids: number[], place: string): Promise<number> {
  let n = 0;
  for (let i = 0; i < ids.length; i += 400) {
    const [r] = await db
      .select({ n: sql<number>`COALESCE(SUM(${collectionItems.quantity}), 0)` })
      .from(collectionItems)
      .where(and(inArray(collectionItems.id, ids.slice(i, i + 400)), eq(collectionItems.location, place)));
    n += Number(r?.n ?? 0);
  }
  return n;
}

/**
 * A batch's columns without its undo record (for imports before December 2026, a copy of every
 * stack from that app: megabytes for a big collection), plus whether it has one. Only Undo reads it.
 */
const batchColumns = {
  id: importBatches.id,
  source: importBatches.source,
  filename: importBatches.filename,
  createdAt: importBatches.createdAt,
  rowCount: importBatches.rowCount,
  matchedCount: importBatches.matchedCount,
  unmatchedCount: importBatches.unmatchedCount,
  mode: importBatches.mode,
  undoneAt: importBatches.undoneAt,
  hasSnapshot: sql<boolean>`${importBatches.snapshot} IS NOT NULL`.mapWith(Boolean),
  hasChanges: sql<boolean>`${importBatches.changes} IS NOT NULL`.mapWith(Boolean),
};

/** Can this import still be undone? Only the latest import of its source, and only once. */
export async function canUndo(db: Db, batchId: number): Promise<boolean> {
  const [b] = await db
    .select({ id: importBatches.id, source: importBatches.source, undoneAt: importBatches.undoneAt, hasSnapshot: batchColumns.hasSnapshot, hasChanges: batchColumns.hasChanges })
    .from(importBatches)
    .where(eq(importBatches.id, batchId));
  if (!b || b.undoneAt || !(b.hasSnapshot || b.hasChanges)) return false;
  const [latest] = await db
    .select({ id: importBatches.id })
    .from(importBatches)
    .where(and(eq(importBatches.source, b.source), isNull(importBatches.undoneAt)))
    .orderBy(desc(importBatches.id))
    .limit(1);
  return latest?.id === b.id;
}

/**
 * What Undo would do now, for the sheet that asks first.
 * - "changes" (imports since December 2026): `undo` is how many of the import's own changes it
 *   reverses; `kept` names the cards it leaves as they are, because they changed after the import.
 * - "snapshot" (older imports): the app's cards go back to a copy taken before the import, so
 *   `since` counts the cards from that app changed after it, which Undo puts back too.
 */
export type UndoPreview = ({ kind: "changes"; undo: number } & Kept) | { kind: "snapshot"; since: number };
/** The cards Undo leaves as they are: how many, and the first few names. */
export type Kept = { kept: number; names: string[] };

/**
 * The rule for an import that kept its changes: Undo reverses only what the import did, and only
 * where that's still exactly as the import left it (the stack's updatedAt is still the import's).
 * - A stack it made comes out. If you've changed it since (moved, counted, tagged, sold some), it
 *   stays as it is; if it's gone already, there's nothing to do.
 * - A stack it changed goes back to how it was. If you've changed or removed it since, it stays as
 *   it is.
 * - A stack it removed comes back, unless an identical one has appeared since.
 * Stacks left alone are named in the sheet before you confirm, and on the import's page after.
 */
type UndoPlan = {
  drop: CollectionItem[];
  restore: { before: StackBefore; now: CollectionItem }[];
  readd: CollectionItem[];
  /** Oracle ids of the cards left as they are. */
  kept: string[];
};

async function planUndo(db: Db, changes: ImportChanges, source: string): Promise<UndoPlan> {
  const ids = [...changes.made, ...changes.changed.map((c) => c.id)];
  const current = new Map<number, CollectionItem>();
  for (let i = 0; i < ids.length; i += 400) {
    for (const r of await db
      .select()
      .from(collectionItems)
      .where(inArray(collectionItems.id, ids.slice(i, i + 400))))
      current.set(r.id, r);
  }
  const plan: UndoPlan = { drop: [], restore: [], readd: [], kept: [] };
  for (const id of changes.made) {
    const now = current.get(id);
    if (now?.updatedAt === changes.at) plan.drop.push(now);
    else if (now) plan.kept.push(now.oracleId);
  }
  for (const before of changes.changed) {
    const now = current.get(before.id);
    if (now?.updatedAt === changes.at) plan.restore.push({ before, now });
    else plan.kept.push(now?.oracleId ?? before.oracleId);
  }
  if (changes.removed.length) {
    // A removed stack comes back with its id, unless one just like it is there now.
    const printingIds = [...new Set(changes.removed.map((r) => r.printingId))];
    const there = new Set<string>();
    for (let i = 0; i < printingIds.length; i += 400) {
      for (const r of await db
        .select()
        .from(collectionItems)
        .where(and(eq(collectionItems.source, source), inArray(collectionItems.printingId, printingIds.slice(i, i + 400)))))
        there.add(stackKey(r));
    }
    for (const r of changes.removed) {
      if (there.has(stackKey(r))) plan.kept.push(r.oracleId);
      else plan.readd.push(r);
    }
  }
  return plan;
}

/** The cards left as they are (once each), with the first few names. */
async function keptOf(db: Db, oracleIds: string[]): Promise<Kept> {
  const ids = [...new Set(oracleIds)];
  if (!ids.length) return { kept: 0, names: [] };
  const first = ids.slice(0, 20);
  const rows = await db.select({ oracleId: cards.oracleId, name: cards.name }).from(cards).where(inArray(cards.oracleId, first));
  const name = new Map(rows.map((r) => [r.oracleId, r.name]));
  return { kept: ids.length, names: first.map((id) => name.get(id)).filter((n): n is string => !!n) };
}

async function undoRecord(db: Db, batchId: number) {
  const [b] = await db
    .select({ source: importBatches.source, createdAt: importBatches.createdAt, changes: importBatches.changes, result: importBatches.result })
    .from(importBatches)
    .where(eq(importBatches.id, batchId));
  return b && { ...b, changes: b.changes as ImportChanges | null, result: b.result as ImportResult | null };
}

/** What Undo would do to this import now (see UndoPreview), or undefined when it can't be undone. */
export async function previewUndo(db: Db, batchId: number): Promise<UndoPreview | undefined> {
  if (!(await canUndo(db, batchId))) return undefined;
  const b = (await undoRecord(db, batchId))!;
  if (b.changes) {
    const plan = await planUndo(db, b.changes, b.source);
    return { kind: "changes", undo: plan.drop.length + plan.restore.length + plan.readd.length, ...(await keptOf(db, plan.kept)) };
  }
  return { kind: "snapshot", since: await changedSince(db, batchId, b.source, b.createdAt) };
}

/**
 * Old-style imports: how many cards from this app were changed after the import (moved, counted,
 * removed or sold, by the activity log; tagged or priced, by their updatedAt), all of which a
 * snapshot Undo puts back as they were.
 */
async function changedSince(db: Db, batchId: number, source: string, createdAt: string): Promise<number> {
  const [[b], now, events] = await db.batch([
    db.select({ snapshot: importBatches.snapshot }).from(importBatches).where(eq(importBatches.id, batchId)),
    db
      .select({ printingId: collectionItems.printingId, addedAt: collectionItems.addedAt, updatedAt: collectionItems.updatedAt })
      .from(collectionItems)
      .where(eq(collectionItems.source, source)),
    db
      .selectDistinct({ printingId: collectionEvents.printingId })
      .from(collectionEvents)
      .where(and(gt(collectionEvents.at, createdAt), isNotNull(collectionEvents.printingId), inArray(collectionEvents.kind, ["count", "move", "remove", "sold"]))),
  ]);
  const fromSource = new Set([...now.map((r) => r.printingId), ...((b?.snapshot ?? []) as { printingId?: string }[]).map((r) => r.printingId)]);
  const changed = new Set(events.map((e) => e.printingId!).filter((p) => fromSource.has(p)));
  // A stack's updatedAt moves on from when it was added only when it's changed.
  for (const r of now) if (r.updatedAt && r.updatedAt > createdAt && r.updatedAt !== r.addedAt) changed.add(r.printingId);
  return changed.size;
}

/**
 * Undo an import. One made since December 2026 reverses exactly what it did, where that's still as
 * the import left it (see planUndo); one made before puts this source's stacks back as a snapshot
 * taken before it (same IDs, so deck links survive). Cards from other sources are never touched.
 * Decks holding copies the undo takes away let go of them, and decks the import took copies from
 * are dealt again once the copies are back. Returns what it did, or undefined when it can't be undone.
 */
export async function undoImport(db: Db, batchId: number): Promise<({ undone: number } & Kept) | undefined> {
  if (!(await canUndo(db, batchId))) return undefined;
  const b = (await undoRecord(db, batchId))!;
  if (!b.changes) {
    await undoSnapshot(db, batchId, b.source, b.result);
    return { undone: 0, kept: 0, names: [] };
  }
  const changes = b.changes;
  const plan = await planUndo(db, changes, b.source);
  const holders = plan.drop.length || plan.restore.length ? await holdersByStack(db) : new Map<number, Holder[]>();
  const release = [
    ...plan.drop.flatMap((r) => mustRelease(holders.get(r.id) ?? [], 0)),
    ...plan.restore.flatMap(({ before }) => mustRelease(holders.get(before.id) ?? [], before.quantity)),
  ];
  const at = new Date().toISOString();
  const undo = { undone: plan.drop.length + plan.restore.length + plan.readd.length, ...(await keptOf(db, plan.kept)) };
  // Each write only applies while the stack is still as the import left it, in case it changed
  // since the plan was read.
  const unchanged = eq(collectionItems.updatedAt, changes.at);
  const statements: BatchItem<"sqlite">[] = [
    ...unlinkStatements(
      db,
      release.map((h) => h.id),
    ),
    ...chunk(plan.drop.map((r) => r.id)).map((c) => db.delete(collectionItems).where(and(inArray(collectionItems.id, c), unchanged))),
    ...plan.restore.map(({ before }) =>
      db
        .update(collectionItems)
        .set({
          quantity: before.quantity,
          purchasePrice: before.purchasePrice,
          tags: before.tags,
          printingConfidence: before.printingConfidence,
          matchNote: before.matchNote,
          batchId: before.batchId,
          updatedAt: at,
        })
        .where(and(eq(collectionItems.id, before.id), unchanged)),
    ),
    ...chunk(plan.readd, 100).map((rows) =>
      db
        .insert(collectionItems)
        .values(rows.map((r) => ({ ...r, updatedAt: at })))
        .onConflictDoNothing(),
    ),
    // Cards the import took off the want list go back on.
    ...rewantStatements(db, changes.wants ?? []),
    db
      .update(importBatches)
      .set({ undoneAt: at, result: { ...(b.result ?? {}), undo } as Record<string, unknown> })
      .where(eq(importBatches.id, batchId)),
  ];
  await runBatch(db, statements);
  const net = plan.readd.reduce((n, r) => n + r.quantity, 0) + plan.restore.reduce((n, { before, now }) => n + before.quantity - now.quantity, 0) - plan.drop.reduce((n, r) => n + r.quantity, 0);
  await logEvents(db, [{ kind: "import", quantity: net, detail: `${sourceLabel(b.source)} import undone` }]);
  await redeal(db, [...release.map((h) => h.deckId), ...(b.result?.diff?.decks ?? [])]);
  return undo;
}

const chunk = <T>(xs: T[], n = 400) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Imports from before December 2026: this source's stacks go back to the snapshot taken before it. */
async function undoSnapshot(db: Db, batchId: number, source: string, result: ImportResult | null) {
  const [b] = await db.select({ snapshot: importBatches.snapshot }).from(importBatches).where(eq(importBatches.id, batchId));
  const snapshot = (b?.snapshot ?? []) as CollectionItem[];
  const at = new Date().toISOString();
  // Decks holding copies the undo takes away (stacks the import made or grew) let go of them, and
  // decks the import took copies from are dealt again once the stacks are back.
  const before = new Map(snapshot.map((r) => [r.id, r.quantity]));
  const current = await db.select({ id: collectionItems.id }).from(collectionItems).where(eq(collectionItems.source, source));
  const holders = current.length ? await holdersByStack(db) : new Map<number, Holder[]>();
  const release = current.flatMap((c) => mustRelease(holders.get(c.id) ?? [], before.get(c.id) ?? 0));
  await db.transaction(async (tx) => {
    for (const st of unlinkStatements(
      tx,
      release.map((h) => h.id),
    ))
      await st;
    await tx.delete(collectionItems).where(eq(collectionItems.source, source));
    for (let i = 0; i < snapshot.length; i += 200) await tx.insert(collectionItems).values(snapshot.slice(i, i + 200).map((r) => ({ ...r, updatedAt: at })));
    await tx.update(importBatches).set({ undoneAt: at }).where(eq(importBatches.id, batchId));
  });
  await redeal(db, [...release.map((h) => h.deckId), ...(result?.diff?.decks ?? [])]);
}

/** A batch, what it did (`result`, null for imports made before results were kept) and its unmatched rows. */
export async function getBatch(db: Db, id: number) {
  const [[row], misses] = await db.batch([
    db
      .select({ ...batchColumns, result: importBatches.result })
      .from(importBatches)
      .where(eq(importBatches.id, id)),
    db.select().from(unmatchedRows).where(eq(unmatchedRows.batchId, id)).orderBy(unmatchedRows.rowNumber),
  ]);
  if (!row) return undefined;
  const { result, ...batch } = row;
  return { batch, result: (result as ImportResult | null) ?? null, misses, open: misses.filter((m) => !m.resolvedAt).length };
}

export type MissResolution = "added" | "not-owned";

/** Mark an unmatched row as dealt with (or open again with null). Returns the row, or undefined if it isn't there. */
export async function resolveMiss(db: Db, batchId: number, rowId: number, resolution: MissResolution | null) {
  const [row] = await db
    .update(unmatchedRows)
    .set({ resolution, resolvedAt: resolution ? new Date().toISOString() : null })
    .where(and(eq(unmatchedRows.id, rowId), eq(unmatchedRows.batchId, batchId)))
    .returning();
  return row;
}

/**
 * The import's next row still to fix after row `rowNumber` of the file (going round to the first),
 * and how many are still open, so the add page can offer it once a fix is saved.
 */
export async function nextOpenMiss(db: Db, batchId: number, rowNumber: number) {
  const open = and(eq(unmatchedRows.batchId, batchId), isNull(unmatchedRows.resolvedAt));
  const cols = {
    id: unmatchedRows.id,
    rowNumber: unmatchedRows.rowNumber,
    name: unmatchedRows.name,
    setCode: unmatchedRows.setCode,
    collectorNumber: unmatchedRows.collectorNumber,
    quantity: unmatchedRows.quantity,
  };
  const [after, first, [count]] = await db.batch([
    db.select(cols).from(unmatchedRows).where(and(open, gt(unmatchedRows.rowNumber, rowNumber))).orderBy(unmatchedRows.rowNumber).limit(1),
    db.select(cols).from(unmatchedRows).where(open).orderBy(unmatchedRows.rowNumber).limit(1),
    db.select({ n: sql<number>`COUNT(*)` }).from(unmatchedRows).where(open),
  ]);
  return { next: after[0] ?? first[0] ?? null, left: Number(count?.n ?? 0) };
}

/** Unmatched rows not marked done yet, per batch. Batches with none are left out. */
export async function openMissCounts(db: Db, batchIds: number[]): Promise<Map<number, number>> {
  if (!batchIds.length) return new Map();
  const rows = await db
    .select({ batchId: unmatchedRows.batchId, n: sql<number>`COUNT(*)` })
    .from(unmatchedRows)
    .where(and(inArray(unmatchedRows.batchId, batchIds), isNull(unmatchedRows.resolvedAt)))
    .groupBy(unmatchedRows.batchId);
  return new Map(rows.map((r) => [r.batchId, Number(r.n)]));
}

/** The latest imports, newest first, without their undo snapshots. */
export async function recentBatches(db: Db, limit = 10) {
  return db.select(batchColumns).from(importBatches).orderBy(desc(importBatches.id)).limit(limit);
}

export function sourceLabel(source: string): string {
  if (source === "text") return "Card list";
  if (source.startsWith("csv:")) return SOURCE_LABELS[source.slice(4) as CsvSource] ?? source;
  return source.charAt(0).toUpperCase() + source.slice(1);
}
