import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/db/client";
import { canUndo, getBatch, sourceLabel } from "@/lib/collection/import";
import { formatDateTime } from "@/lib/format";
import { ImportMisses } from "@/components/add/ImportMisses";
import { ImportOutcome } from "@/components/add/ImportOutcome";
import { cap, cardsFrom, importModeLabel, plural, someNames } from "@/components/add/text";
import { TopBar } from "@/components/shell/TopBar";
import { UndoImportButton } from "@/components/UndoImportButton";
import { Badge } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function ImportResult({ params }: { params: Promise<{ id: string }> }) {
  const id = Number.parseInt((await params).id, 10);
  const db = await getDb();
  const result = Number.isFinite(id) ? await getBatch(db, id) : undefined;
  if (!result) notFound();
  const undoable = await canUndo(db, id);
  const { batch, misses, open } = result;
  const label = sourceLabel(batch.source);
  const title = batch.filename ?? label;
  const when = formatDateTime(batch.createdAt);
  const undone = batch.undoneAt ? formatDateTime(batch.undoneAt) : null;
  const undo = result.result?.undo;
  // "Put these in": where the rows the file gave no place went.
  const place = result.result?.place;

  return (
    <div className="space-y-6">
      {/* The file's name is the top bar's title, and Back goes to Import a file. */}
      <TopBar inPage title={title} />

      {/* Summary strip: how it matched, what it did, what needs you, where it came from, and when. */}
      <section aria-label="Summary" className="max-w-3xl space-y-4 rounded-2xl border border-line bg-panel p-4 sm:p-5">
        <p className="text-lg">
          <span className="grad-text font-[family-name:var(--font-sora)] text-3xl font-bold tabular-nums">
            {batch.matchedCount.toLocaleString("en-AU")} of {batch.rowCount.toLocaleString("en-AU")}
          </span>{" "}
          <span className="text-muted">rows matched</span>
        </p>
        <ul className="flex flex-wrap gap-2" aria-label="Status">
          {undone && (
            <li>
              <Badge tone="warn" className="px-2 py-1">
                Undone
              </Badge>
            </li>
          )}
          <li>
            <Badge className="px-2 py-1">{importModeLabel(batch.mode, label)}</Badge>
          </li>
          {!undone && (
            <li>
              {open > 0 ? (
                <Badge tone="warn" className="px-2 py-1">
                  {open} need{open === 1 ? "s" : ""} you
                </Badge>
              ) : (
                <Badge tone="ok" className="px-2 py-1">
                  Nothing needs you
                </Badge>
              )}
            </li>
          )}
        </ul>
        {!undone && <ImportOutcome result={result.result} batchId={batch.id} />}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted">From</dt>
          <dd className="min-w-0 break-words">
            {batch.filename ? (
              <>
                {batch.filename} <span className="text-muted">· {label}</span>
              </>
            ) : (
              `A pasted ${label.toLowerCase()}`
            )}
          </dd>
          <dt className="text-muted">Imported</dt>
          <dd>{when}</dd>
          {place && (
            <>
              <dt className="text-muted">Put in</dt>
              <dd className="min-w-0 break-words">
                <Link href={`/collection?loc=${encodeURIComponent(place.name)}`} className="font-medium text-accent">
                  {place.name}
                </Link>
                <span className="text-muted">
                  {" "}
                  · {plural(place.copies, "copy", "copies")}
                  {result.result?.diff ? " new to your collection" : ""} that had no place in the file
                </span>
              </dd>
            </>
          )}
          {undone && (
            <>
              <dt className="text-muted">Undone</dt>
              <dd>
                {undone}.{" "}
                {!batch.hasChanges
                  ? `${cap(cardsFrom(label))} are back as they were before it.`
                  : undo?.kept
                    ? `What it did is undone, except on ${undo.kept === 1 ? "1 card" : `${undo.kept.toLocaleString("en-AU")} cards`} you’d changed since, left as ${undo.kept === 1 ? "it was" : "they were"}: ${someNames(undo.names, undo.kept)}.`
                    : "What it did is undone."}
              </dd>
            </>
          )}
        </dl>
        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
          {undone ? (
            <Link href="/import" className="inline-flex min-h-12 items-center rounded-md bg-accent px-5 text-base font-medium text-accent-fg">
              Import a file
            </Link>
          ) : (
            <Link href={`/collection?batch=${batch.id}&sort=added`} className="inline-flex min-h-12 items-center rounded-md bg-accent px-5 text-base font-medium text-accent-fg">
              See these cards
            </Link>
          )}
          {undoable && <UndoImportButton batchId={batch.id} label={label} when={when} />}
        </div>
        {!undoable && !undone && (
          <p className="text-xs text-muted">
            {batch.hasSnapshot || batch.hasChanges
              ? `Only the latest import from ${label} can be undone, and a newer one came after this.`
              : "This import can’t be undone: it was made before Undo kept a copy of your cards."}
          </p>
        )}
      </section>

      {/* Rows that need you come first, each with a one-tap way to add it by hand or mark it done. */}
      {misses.length > 0 && <ImportMisses batchId={batch.id} misses={misses} undone={Boolean(undone)} place={place?.name} />}
    </div>
  );
}
