import Link from "next/link";
import { getDb } from "@/db/client";
import { CommanderThemePicker } from "@/components/CommanderThemePicker";
import { CommanderSuggestions } from "@/components/decks/CommanderSuggestions";
import { LookFinder } from "@/components/decks/LookFinder";
import { ChevronIcon, fmt } from "@/components/decks/bits";
import { commandersForLook } from "@/lib/aesthetic/commanders";
import { ownedLooks } from "@/lib/aesthetic/data";
import { lookFromParams, lookHref, lookToParams, type LookParams } from "@/lib/aesthetic/params";
import { aestheticLabel, hasAesthetic, type Aesthetic } from "@/lib/aesthetic/settings";
import { colourName } from "@/lib/cards/colours";
import { colorsParam, parseColors } from "@/lib/cards/normalize";
import { artIndex } from "@/lib/vibes/art-index";
import { getVibe } from "@/lib/vibes/store";

export const dynamic = "force-dynamic";

/*
 * Start from a look (Brayden, 2026-12-10): build a deck around how it should look instead of a
 * theme. Pick a vibe, what the art shows, full art or an artist, and see the commanders whose own art
 * suits it, ranked with how many of your cards in their colours are in the look. A commander's
 * arrow starts a new deck with the look already set (strongly preferred by default); a theme is
 * optional there. The ranking is commandersForLook() (src/lib/aesthetic/commanders.ts).
 *
 * Adding a theme here goes to Find a commander with the look and the theme together (Brayden,
 * 2026-12-14), for commanders that suit both.
 */

/** Commanders per list, and how many more "Show more" adds. */
const STEP = 12;

export default async function StartFromLook({ searchParams }: { searchParams: Promise<LookParams & { colors?: string; n?: string }> }) {
  const sp = await searchParams;
  const db = await getDb();
  const parsed = lookFromParams(sp);
  const colors = parseColors(sp.colors);
  const cp = colors === undefined ? undefined : colorsParam(colors);
  const limit = Math.min(96, Math.max(STEP, Number(sp.n) || STEP));
  const [vibe, mine] = await Promise.all([parsed.vibeId ? getVibe(db, parsed.vibeId) : Promise.resolve(undefined), ownedLooks(db)]);
  const look: Aesthetic = {
    looks: parsed.looks,
    tags: parsed.tags,
    ...(vibe ? { vibe: { id: vibe.id, name: vibe.name } } : {}),
    // Starting from a look, it leads: strongly preferred unless you say otherwise.
    strength: parsed.strength ?? "strong",
  };
  const chosen = hasAesthetic(look);
  const result = chosen ? await commandersForLook(db, look, { colors, limit }) : undefined;
  const startQuery = lookToParams(look).toString();
  const more = lookHref("/decks/look", look, { colors: cp, n: String(limit + STEP) });
  const noIndex = !!look.vibe && !(await artIndex());
  const label = aestheticLabel(look);

  return (
    <div className="space-y-5">
      <div className="max-w-xl space-y-3">
        {!chosen && (
          <p className="px-1 text-sm text-muted">
            Build a deck around how it looks instead of a theme. Pick a vibe, what the art shows or a printing look, and you’ll see commanders whose own art suits it, with how many of your
            cards in their colours fit too. A theme is optional: you can add one after picking the commander.
          </p>
        )}
        <LookFinder
          key={startQuery + (cp ?? "")}
          initial={look}
          colours={colors}
          owned={[...mine.looks].map(([id, copies]) => ({ id, copies }))}
          artists={mine.artists}
          folded={!!result}
        />
        {chosen && (
          <div className="space-y-2" role="group" aria-labelledby="look-theme">
            <h2 id="look-theme" className="px-1 text-sm font-medium text-muted">
              Add a theme too (optional)
            </h2>
            <CommanderThemePicker colors={cp} look={startQuery} />
          </div>
        )}
        {!chosen && (
          <Link href="/decks/commanders" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
            Or find a commander by theme
            <ChevronIcon />
          </Link>
        )}
      </div>

      {result && (
        <>
          <p className="max-w-xl px-1 text-sm text-muted">
            {label}
            {colors !== undefined ? ` · ${colourName(colors)}` : ""} · {fmt(result.ownedInLook)} of your cards fit this look.
            {noIndex ? " Vibe scores aren’t available right now, so only the other parts of the look count." : ""}
          </p>
          <div className="space-y-6 lg:grid lg:grid-cols-2 lg:items-start lg:gap-6 lg:space-y-0">
            <section aria-labelledby="look-owned" className="space-y-3">
              <h2 id="look-owned" className="flex items-baseline gap-2 text-lg font-semibold">
                You own
                {result.owned.length > 0 && <span className="text-sm font-normal text-muted tabular-nums">{fmt(result.owned.length)}{result.moreOwned ? "+" : ""}</span>}
              </h2>
              {result.owned.length ? (
                <CommanderSuggestions list={result.owned} startQuery={startQuery} />
              ) : (
                <p className="rounded-2xl border border-line bg-panel p-4 text-sm text-muted">
                  None of your commanders{colors !== undefined ? ` in ${colourName(colors)}` : ""} suit this look yet. The others are a place to start.
                </p>
              )}
            </section>

            <section aria-labelledby="look-others" className="space-y-3">
              <h2 id="look-others" className="flex items-baseline gap-2 text-lg font-semibold">
                Others in the look
                {result.others.length > 0 && <span className="text-sm font-normal text-muted tabular-nums">{fmt(result.others.length)}{result.moreOthers ? "+" : ""}</span>}
              </h2>
              {result.others.length ? (
                <>
                  <p className="text-sm text-muted">You’d need to buy or proxy the commander. The picture is the printing in the look.</p>
                  <CommanderSuggestions list={result.others} startQuery={startQuery} />
                </>
              ) : (
                <p className="rounded-2xl border border-line bg-panel p-4 text-sm text-muted">No other commander’s art fits this look. Try a looser look, or other colours.</p>
              )}
            </section>
          </div>
          {(result.moreOwned || result.moreOthers) && (
            <Link href={more} scroll={false} className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-accent">
              Show more commanders
              <ChevronIcon className="rotate-90" />
            </Link>
          )}
        </>
      )}
    </div>
  );
}
