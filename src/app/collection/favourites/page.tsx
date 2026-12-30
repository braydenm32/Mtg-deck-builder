import Link from "next/link";
import { getDb } from "@/db/client";
import { BinderPages } from "@/components/collection/BinderPages";
import { favouriteCards } from "@/lib/collection/binder-data";
import { getPriceView } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * The favourites shelf: the cards you've marked as favourites (a card's ⋯ on its own page), as
 * binder pages of their pictures. A favourite is a tag on the copies, so search finds them too
 * (is:favourite) and they stay where they are.
 */
export default async function FavouritesPage() {
  const db = await getDb();
  const [cards, pv] = await Promise.all([favouriteCards(db), getPriceView()]);
  if (!cards.length) {
    return (
      <section className="mx-auto max-w-md space-y-3 rounded-2xl border border-line bg-panel p-6 text-center">
        <h2 className="text-xl font-semibold">No favourites yet</h2>
        <p className="text-sm text-muted">Open a card you own, tap ⋯ beside its copies and choose Add to favourites. Your favourites line up here as pictures.</p>
        <Link href="/collection" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
          Your cards
        </Link>
      </section>
    );
  }
  return (
    <div className="max-w-5xl space-y-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-lg font-semibold">
          {cards.length.toLocaleString("en-AU")} {cards.length === 1 ? "favourite" : "favourites"}
        </h2>
        <Link href={`/collection?q=${encodeURIComponent("is:favourite")}`} className="-my-2 inline-flex min-h-11 shrink-0 items-center text-sm text-muted hover:text-foreground">
          As a list
        </Link>
      </div>
      <BinderPages cards={cards} sort="name" values={!pv.hide} remember={false} />
    </div>
  );
}
