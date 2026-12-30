import Image from "next/image";
import Link from "next/link";
import { ne } from "drizzle-orm";
import { getDb } from "@/db/client";
import { decks } from "@/db/schema";
import { combine, markersFor, pickedDecks, stillToGet, type Packed } from "@/lib/deck/pack-list";
import { kitLine } from "@/lib/deck/status";
import { getDecks } from "@/lib/deck/store";
import { deckTokens } from "@/lib/deck/tokens";

export const dynamic = "force-dynamic";

/** How many decks one evening's list takes. */
const MAX = 4;

/**
 * Game night: pick the decks you're taking, and one list says what to bring: the tokens they make,
 * the counters and markers their cards call for, and what isn't in each deck yet, with each deck's
 * Rule 0 card a tap away. The choice is in the address (?d=3,7), so it needs no saving.
 */
export default async function GameNight({ searchParams }: { searchParams: Promise<{ d?: string | string[] }> }) {
  const db = await getDb();
  const picked = pickedDecks((await searchParams).d, MAX);
  const [all, views] = await Promise.all([db.select({ id: decks.id, name: decks.name }).from(decks).where(ne(decks.status, "retired")).orderBy(decks.name), getDecks(db, picked)]);
  const chosen = picked.map((id) => views.find((v) => v.deck.id === id)).filter((v): v is NonNullable<typeof v> => !!v);
  const tokens = await Promise.all(chosen.map((v) => deckTokens(db, v.deck.id)));

  const href = (ids: number[]) => (ids.length ? `/decks/game-night?d=${ids.join(",")}` : "/decks/game-night");
  const toggle = (id: number) => href(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id].slice(-MAX));

  const tokenList = combine(
    chosen.map((v, i) => ({ deckId: v.deck.id, deckName: v.deck.name, items: tokens[i].tokens })),
    (t) => `${t.name}|${t.typeLine ?? ""}`,
    (t) => ({ label: t.name, sub: t.typeLine, image: t.imageSmall }),
    (t) => t.makers,
  );
  const markerList = combine(
    chosen.map((v) => ({
      deckId: v.deck.id,
      deckName: v.deck.name,
      items: markersFor([...v.commanders, ...v.cards.filter((c) => c.board === "main")]),
    })),
    (m) => m.label,
    (m) => ({ label: m.label }),
    (m) => m.cards,
  );

  return (
    <div className="max-w-2xl space-y-4">
      <section aria-labelledby="gn-decks" className="space-y-2">
        <h2 id="gn-decks" className="text-lg font-semibold">
          Decks for tonight
        </h2>
        {all.length === 0 ? (
          <p className="rounded-xl border border-line bg-panel p-4 text-sm text-muted">No decks yet. Build one first, then pack for game night here.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {all.map((d) => {
              const on = picked.includes(d.id);
              return (
                <Link
                  key={d.id}
                  href={toggle(d.id)}
                  replace
                  scroll={false}
                  aria-pressed={on}
                  className={`inline-flex min-h-11 max-w-full items-center rounded-xl border px-3 text-sm font-medium ${on ? "border-accent bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-foreground" : "border-line text-muted"}`}
                >
                  <span className="truncate">{d.name}</span>
                </Link>
              );
            })}
          </div>
        )}
        {!chosen.length && all.length > 0 && <p className="text-sm text-muted">Pick the two or three you&rsquo;re taking.</p>}
      </section>

      {chosen.length > 0 && (
        <>
          <section aria-labelledby="gn-ready" className="space-y-2">
            <h2 id="gn-ready" className="text-lg font-semibold">
              Each deck
            </h2>
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
              {chosen.map((v) => {
                const left = stillToGet(v);
                const parts = [left.boxes ? `${left.boxes} in your boxes` : "", left.otherDecks ? `${left.otherDecks} in other decks` : "", left.toGet ? `${left.toGet} to buy or proxy` : ""].filter(Boolean);
                // What it's sleeved and carried in, when the deck says (its settings, on the Overview).
                const kit = kitLine(v.deck.settings);
                return (
                  <li key={v.deck.id} className="flex min-h-16 items-center gap-3 p-3">
                    <span className="relative aspect-[488/680] w-9 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
                      {v.commanders[0]?.imageSmall && <Image src={v.commanders[0].imageSmall} alt="" fill sizes="36px" className="object-cover" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{v.deck.name}</span>
                      <span className="block truncate text-sm text-muted">{parts.length ? `Not in the deck yet: ${parts.join(", ")}` : "Every card is in the deck"}</span>
                      {kit && <span className="block text-sm text-muted">{kit}</span>}
                    </span>
                    <Link href={parts.length ? `/decks/${v.deck.id}/missing` : `/decks/${v.deck.id}`} className="inline-flex min-h-11 shrink-0 items-center rounded-lg border border-line px-3.5 text-sm font-medium hover:bg-background">
                      {parts.length ? "Missing" : "Rule 0"}
                    </Link>
                  </li>
                );
              })}
            </ul>
            <p className="text-sm text-muted">Each deck&rsquo;s Rule 0 card is on its Overview, ready to copy into the group chat.</p>
          </section>

          <PackSection id="gn-tokens" title="Tokens" empty="These decks make no tokens." items={tokenList} pictures multi={chosen.length > 1} />
          <PackSection id="gn-markers" title="Counters and markers" empty="Nothing beyond life totals." items={markerList} multi={chosen.length > 1} />
        </>
      )}
    </div>
  );
}

function PackSection({ id, title, empty, items, pictures, multi }: { id: string; title: string; empty: string; items: Packed[]; pictures?: boolean; multi: boolean }) {
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="text-lg font-semibold">
        {title}
        {items.length > 0 && <span className="ml-2 text-sm font-normal text-muted tabular-nums">{items.length}</span>}
      </h2>
      {items.length === 0 ? (
        <p className="rounded-xl border border-line bg-panel p-4 text-sm text-muted">{empty}</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
          {items.map((t) => (
            <li key={`${t.label}|${t.sub ?? ""}`} className="flex min-h-14 items-center gap-3 px-3 py-2">
              {pictures && (
                <span className="relative aspect-[488/680] w-9 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
                  {t.image && <Image src={t.image} alt="" fill sizes="36px" className="object-cover" />}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-medium">
                  {t.label}
                  {t.sub && <span className="font-normal text-muted"> · {t.sub.replace(/^Token /, "")}</span>}
                </span>
                <span className="block truncate text-xs text-muted">
                  {t.decks.map((d) => (multi ? `${d.deckName}: ${d.cards.join(", ")}` : d.cards.join(", "))).join(" · ")}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
