import { cookies } from "next/headers";
import Link from "next/link";
import { getDb } from "@/db/client";
import { cardAvailability } from "@/lib/collection/availability";
import { parseFilters, queryCollection, setName, STACK_PRICE, type CollectionCard } from "@/lib/collection/query";
import { hasSyntax, parseSearch } from "@/lib/collection/search-syntax";
import { CollectionList } from "@/components/CollectionList";
import { CollectionSearch } from "@/components/CollectionSearch";
import { BulkSelect } from "@/components/collection/BulkSelect";
import { CollectionGrid } from "@/components/collection/CollectionGrid";
import { CardPane } from "@/components/cards/CardPane";
import { RememberView } from "@/components/shell/RememberView";
import { chooseView, VIEWS } from "@/lib/view-pref";
import { knownLocations } from "@/lib/collection/locations";
import { viewTotals } from "@/lib/collection/summary";
import { money } from "@/components/ui";
import { getPriceView } from "@/lib/settings";
import { importBatches } from "@/db/schema";
import { sourceLabel } from "@/lib/collection/import";
import { formatDate, formatDateTime } from "@/lib/format";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;

function pageHref(sp: SP, page: number) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string" && v && k !== "page") q.set(k, v);
  if (page > 1) q.set("page", String(page));
  const s = q.toString();
  return s ? `/collection?${s}` : "/collection";
}

/** Runs of cards in the same group, in order (one untitled run when the view isn't grouped). */
function sections(cards: CollectionCard[]) {
  const out: { title: string; cards: CollectionCard[] }[] = [];
  for (const c of cards) {
    const title = c.group ?? "";
    if (out.at(-1)?.title !== title) out.push({ title, cards: [] });
    out.at(-1)!.cards.push(c);
  }
  return out;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-AU")} ${n === 1 ? one : many}`;

export default async function CollectionPage({ searchParams }: { searchParams: Promise<SP> }) {
  const [sp, jar] = await Promise.all([searchParams, cookies()]);
  // Rows or pictures: as the address says, else as this device last showed it.
  const view = chooseView("collection", sp.view, jar.get(VIEWS.collection.cookie)?.value);
  const f = { ...parseFilters(sp), view: view === "grid" ? ("grid" as const) : undefined };
  const db = await getDb();
  // The set list for the filters loads when they open (/api/collection/sets); here only the chosen set's name.
  const [result, pv, places, set, batch] = await Promise.all([
    queryCollection(db, f, { totals: viewTotals }),
    getPriceView(),
    knownLocations(db),
    f.set ? setName(db, f.set).then((name) => ({ code: f.set!, name: name ?? f.set!.toUpperCase() })) : undefined,
    f.batch ? db.select({ source: importBatches.source, createdAt: importBatches.createdAt }).from(importBatches).where(eq(importBatches.id, f.batch)) : undefined,
  ]);
  // "What just came in": which import, or since when the scan session ran.
  const cameIn = {
    batch: batch?.[0] ? `From the ${sourceLabel(batch[0].source)} import, ${formatDate(batch[0].createdAt)}` : "From one import",
    scanned: f.scanned ? `Scanned since ${formatDateTime(f.scanned)}` : "",
  };
  const { cards, totals, page, pages, summary: t } = result;

  // The top bar carries the title, so the page opens on the search.
  const availability = await cardAvailability(db, cards.map((c) => c.oracleId));
  const narrowed = Boolean(f.ci || f.type || f.rarity || f.set || f.commander || f.loc || f.nohome || f.batch || f.scanned);
  const filtered = Boolean(f.q) || narrowed;
  const value = money(t.value, pv);
  const approx = t.estimated > 0 || t.unpriced > 0;

  if (t.copies === 0 && !filtered) {
    return (
      <section className="mx-auto max-w-md space-y-4 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">No cards yet</h2>
        <p className="text-sm text-muted">Add the cards you own, and this is where you&rsquo;ll check what you have, where it is, and whether a copy is free.</p>
        <div className="flex flex-col gap-2 sm:flex-row sm:justify-center">
          <Link href="/collection/add" className="inline-flex min-h-12 items-center justify-center rounded-xl bg-accent px-5 font-semibold text-accent-fg">
            Add cards
          </Link>
          <Link href="/import" className="inline-flex min-h-12 items-center justify-center rounded-xl border border-line px-5">
            Import a file
          </Link>
        </div>
      </section>
    );
  }

  // Search terms the syntax didn't understand were left out: say so, rather than quietly ignoring them.
  const unknown = f.q && hasSyntax(f.q) ? parseSearch(f.q, STACK_PRICE).unknown : [];
  const params = Object.fromEntries(Object.entries(sp).filter((e): e is [string, string] => typeof e[1] === "string"));
  // R1 · R2 · R3: one quiet line. "≈" links to the note that says which copies were estimated.
  // With nothing matching, the message below says so, and the line would only repeat it with zeros.
  const summary =
    t.copies === 0
      ? { counts: [], value: null, valueNote: null }
      : {
          counts: [plural(t.copies, "card", "cards"), t.proxies > 0 ? plural(t.proxies, "proxy", "proxies") : "", `${t.unique.toLocaleString("en-AU")} unique`].filter(Boolean),
          // In AUD the money already says "≈" (a converted price), so it isn't said twice.
          value: value && (approx && !value.startsWith("≈") ? `≈ ${value}` : value),
          valueNote: value && approx ? "#value-note" : null,
        };

  return (
    <CollectionSearch f={f} params={params} set={set} places={places.map((p) => p.location)} hidePrices={pv.hide} summary={summary} cameIn={cameIn}>
      <RememberView screen="collection" view={view} />
      {unknown.length > 0 && (
        <p className="mb-3 text-[13px] text-muted">
          Left out of the search, as it isn&rsquo;t something it understands: {unknown.map((u) => `“${u}”`).join(", ")}. The filters button has search tips.
        </p>
      )}
      {cards.length === 0 ? (
        <div className="space-y-3 rounded-2xl border border-dashed border-line p-6 text-center">
          <p>
            {f.q ? (
              <>
                You don&rsquo;t own a card matching &ldquo;{f.q}&rdquo;{narrowed ? " with these filters" : ""}.
              </>
            ) : (
              "No cards match these filters."
            )}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Link href="/collection" className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm">
              Show all cards
            </Link>
            <Link
              href={f.q ? `/collection/add?q=${encodeURIComponent(f.q)}` : "/collection/add"}
              className="inline-flex min-h-11 items-center rounded-xl px-4 text-sm text-muted hover:text-foreground"
            >
              {f.q ? `Add “${f.q}”` : "Add a card"}
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* On a wide laptop the card under the pointer stays in view, large, beside the rows. */}
          <CardPane on={view === "list"}>
          <BulkSelect query={new URLSearchParams(params).toString()} total={totals.unique} places={places} current={f.loc}>
            {sections(cards).map((sec, i) => (
              <section key={`${sec.title}-${i}`} className={sec.title ? "space-y-2 pt-2 first:pt-0" : undefined} aria-label={sec.title || undefined}>
                {sec.title && <h2 className="px-1 text-sm font-semibold">{sec.title}</h2>}
                {f.view === "grid" ? (
                  <CollectionGrid cards={sec.cards} availability={availability} prices={pv} />
                ) : (
                  <CollectionList cards={sec.cards} availability={availability} prices={pv} />
                )}
              </section>
            ))}
          </BulkSelect>
          </CardPane>
          {pages > 1 && (
            <nav aria-label="Pages" className="flex items-center justify-between gap-2">
              {page > 1 ? (
                <Link className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm" href={pageHref(sp, page - 1)}>
                  ← Previous
                </Link>
              ) : (
                <span className="inline-flex min-h-11 items-center px-4 text-sm text-muted opacity-50" aria-hidden>
                  ← Previous
                </span>
              )}
              <span className="text-sm text-muted tabular-nums">
                Page {page} of {pages}
              </span>
              {page < pages ? (
                <Link className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm" href={pageHref(sp, page + 1)}>
                  Next →
                </Link>
              ) : (
                <span className="inline-flex min-h-11 items-center px-4 text-sm text-muted opacity-50" aria-hidden>
                  Next →
                </span>
              )}
            </nav>
          )}
          {value && approx && (
            <p id="value-note" className="text-xs text-muted">
              ≈{" "}
              {[
                t.estimated > 0 && `${plural(t.estimated, "copy was", "copies were")} priced from a similar printing or another finish`,
                t.unpriced > 0 && `${plural(t.unpriced, "copy has", "copies have")} no price yet and ${t.unpriced === 1 ? "isn’t" : "aren’t"} counted`,
              ]
                .filter(Boolean)
                .join("; ")}
              .
            </p>
          )}
        </div>
      )}
    </CollectionSearch>
  );
}
