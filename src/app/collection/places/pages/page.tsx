import { cookies } from "next/headers";
import Link from "next/link";
import { getDb } from "@/db/client";
import { BinderPages } from "@/components/collection/BinderPages";
import { BINDER_MAX } from "@/lib/collection/binder";
import { binderCards } from "@/lib/collection/binder-data";
import { knownLocations } from "@/lib/collection/locations";
import { getPriceView } from "@/lib/settings";
import { chooseView, VIEWS } from "@/lib/view-pref";

export const dynamic = "force-dynamic";

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-AU")} ${n === 1 ? one : many}`;

/**
 * A box or binder as pages of nine pockets, to flip through like the real one (?loc=<its name>). The
 * app knows the binder a card is in, not the pocket, so the pages follow the order you pick. With no
 * place named, it lists yours to choose from.
 */
export default async function BinderPagesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [sp, jar] = await Promise.all([searchParams, cookies()]);
  const loc = (Array.isArray(sp.loc) ? sp.loc[0] : sp.loc)?.trim() ?? "";
  const db = await getDb();

  if (!loc) {
    const places = await knownLocations(db);
    if (!places.length) {
      return (
        <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
          <h2 className="text-xl font-semibold">No boxes or binders yet</h2>
          <p className="text-sm text-muted">When your cards are in a box or binder here, you can flip through it nine cards at a time.</p>
          <Link href="/collection/places" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
            Boxes and binders
          </Link>
        </section>
      );
    }
    return (
      <div className="max-w-2xl space-y-2">
        <h2 className="px-1 text-lg font-semibold">Pick one to flip through</h2>
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
          {places.map((p) => (
            <li key={p.location}>
              <Link href={`/collection/places/pages?loc=${encodeURIComponent(p.location)}`} className="flex min-h-14 items-center justify-between gap-3 px-4 py-2 hover:bg-(--panel-2)">
                <span className="min-w-0 truncate font-medium">{p.location}</span>
                <span className="shrink-0 text-sm text-muted tabular-nums">{plural(p.copies, "card", "cards")}</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const [cards, pv] = await Promise.all([binderCards(db, loc), getPriceView()]);
  const listHref = `/collection?loc=${encodeURIComponent(loc)}`;
  if (!cards.length) {
    return (
      <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">Nothing in {loc}</h2>
        <p className="text-sm text-muted">There are no cards in a box or binder by that name.</p>
        <Link href="/collection/places" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
          Boxes and binders
        </Link>
      </section>
    );
  }
  const sort = chooseView("binder", sp.sort, jar.get(VIEWS.binder.cookie)?.value);
  const copies = cards.reduce((n, c) => n + c.quantity, 0);
  return (
    <div className="max-w-5xl space-y-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="min-w-0 truncate text-lg font-semibold">{loc}</h2>
        <Link href={listHref} className="-my-2 inline-flex min-h-11 shrink-0 items-center text-sm text-muted hover:text-foreground">
          {plural(copies, "card", "cards")} · as a list
        </Link>
      </div>
      <BinderPages cards={cards} sort={pv.hide && sort === "value" ? "colour" : sort} values={!pv.hide} />
      {cards.length >= BINDER_MAX && <p className="text-[13px] text-muted">Showing the first {BINDER_MAX.toLocaleString("en-AU")} by name. The list has them all.</p>}
    </div>
  );
}
