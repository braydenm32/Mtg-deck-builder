import Link from "next/link";
import { redirect } from "next/navigation";
import { getDb } from "@/db/client";
import { CommanderColourFilter } from "@/components/CommanderColourFilter";
import { colourName } from "@/lib/cards/colours";
import { CommanderThemePicker } from "@/components/CommanderThemePicker";
import { colorsParam, parseColors } from "@/lib/cards/normalize";
import { ChevronIcon, fmt } from "@/components/decks/bits";
import { CommanderSuggestionSection } from "@/components/decks/CommanderSuggestions";
import { LookFinder } from "@/components/decks/LookFinder";
import { RandomCommander } from "@/components/decks/RandomCommander";
import { ReadyToBuild } from "@/components/decks/ReadyToBuild";
import { readyToBuild } from "@/lib/deck/ready";
import { commandersForLook } from "@/lib/aesthetic/commanders";
import { ownedLooks } from "@/lib/aesthetic/data";
import { lookFromParams, lookHref, lookToParams, type LookParams } from "@/lib/aesthetic/params";
import { aestheticLabel, hasAesthetic, type Aesthetic } from "@/lib/aesthetic/settings";
import { suggestCommanders, type CommanderSuggestions } from "@/lib/deck/suggest";
import { SUGGESTION_PAGE } from "@/lib/deck/suggest-limits";
import { artIndex } from "@/lib/vibes/art-index";
import { getVibe } from "@/lib/vibes/store";
import { MAX_THEMES, THEMES, joinThemes, themeLabel, themeParts } from "@/lib/deck/themes";
import { THEME_CATALOG, catalogTheme, popularThemes, popularTypes, resolveTheme, type ThemeEntry } from "@/lib/deck/theme-catalog";

export const dynamic = "force-dynamic";

/*
 * Find a commander: pick a theme, or mix up to three (?theme=tokens+angels), and see the commanders you own that fit it,
 * then popular ones on EDHREC you'd need to get. Any of EDHREC's themes or any creature type can be
 * typed or picked. Tapping a commander shows its picture and rules text; its arrow starts a new
 * deck with that commander and theme. The suggestions and their reasons come from suggestCommanders().
 * Before a theme is picked, "Ready to build" ranks the commanders you own by how much of a typical
 * deck for them is free in your boxes (readyToBuild()).
 *
 * A look can go with the theme (Brayden, 2026-12-14: "theme AS WELL AS vibe"): `look`, `tag`, `vibe`
 * and `strict` as Start from a look has them (src/lib/aesthetic/params.ts). Then both lists keep only
 * commanders that suit the theme and the look (commandersForLook() with the theme), and the look goes
 * into New deck too. A look without a theme is Start from a look's.
 */

/** Chips shown before a theme is picked: EDHREC's most played themes and creature types. */
const CHIPS = 18;
const EDHREC_COUNT = THEME_CATALOG.filter((t) => t.decks > 0).length;

/** A slug from a link, or what someone typed without JavaScript ("angel tribal" -> angels). */
const asTheme = (raw: string) => (catalogTheme(raw) || THEMES.some((t) => t.slug === raw) ? raw : resolveTheme(raw));

export default async function CommanderFinder({ searchParams }: { searchParams: Promise<{ theme?: string; colors?: string; with?: string } & LookParams> }) {
  const sp = await searchParams;
  const db = await getDb();
  // `with` is the mix the search added to when the form was sent without JavaScript.
  const raws = [...themeParts(sp.with), ...themeParts(sp.theme)];
  const theme = joinThemes(raws.map(asTheme).filter((t): t is string => !!t));
  const chosen = themeParts(theme);
  // Exact colour identity, e.g. ?colors=BR; "C" is colourless.
  const colors = parseColors(sp.colors);
  const cp = colors === undefined ? undefined : colorsParam(colors);

  // A look to go with the theme. As on Start from a look, it's strongly preferred unless you say otherwise.
  const parsed = lookFromParams(sp);
  const vibe = parsed.vibeId ? await getVibe(db, parsed.vibeId) : undefined;
  const look: Aesthetic = { looks: parsed.looks, tags: parsed.tags, ...(vibe ? { vibe: { id: vibe.id, name: vibe.name } } : {}), strength: parsed.strength ?? "strong" };
  const withLook = hasAesthetic(look);
  // A look alone is Start from a look's page.
  if (withLook && !theme) redirect(lookHref("/decks/look", look, { colors: cp }));
  const lookQuery = withLook ? lookToParams(look).toString() : undefined;

  const [result, mine, ready] = await Promise.all([
    theme || colors !== undefined
      ? withLook
        ? commandersForLook(db, look, { theme, colors, limit: SUGGESTION_PAGE }).then(
            (r): CommanderSuggestions => ({ owned: r.owned, popular: r.others, more: { owned: r.moreOwned, popular: r.moreOthers } }),
          )
        : suggestCommanders(db, theme, { colors })
      : undefined,
    // For the look pickers: your copies in each printing look, and your artists.
    theme ? ownedLooks(db) : undefined,
    // Before a theme or colours: your commanders by how much of a typical deck is free (cached of EDHREC only).
    theme || colors !== undefined ? undefined : readyToBuild(db),
  ]);
  const noIndex = !!look.vibe && !(await artIndex());
  const label = theme ? themeLabel(theme) : colourName(colors);
  const lookText = withLook ? aestheticLabel(look) : "";
  // Changing the themes keeps the look; taking the last theme away leaves the look alone, on its own page.
  const themeHref = (slug: string | undefined) =>
    slug ? lookHref("/decks/commanders", withLook ? look : undefined, { theme: slug, colors: cp }) : withLook ? lookHref("/decks/look", look, { colors: cp }) : `/decks/commanders${cp ? `?colors=${cp}` : ""}`;
  // Quick picks to mix in once a theme is chosen: the most played themes and creature types not already in.
  const mixIn = chosen.length && chosen.length < MAX_THEMES ? [...popularThemes(8), ...popularTypes(8)].filter((t) => !chosen.includes(t.slug)).slice(0, 8) : [];

  return (
    <div className="space-y-5">
      {/* Once a theme is chosen, the search sits here to switch themes; before that, it leads the theme chips. */}
      <div className="max-w-xl">
        <CommanderColourFilter theme={theme} colors={cp} look={lookQuery} />
      </div>
      {result && (
        <div className="max-w-xl space-y-3">
          {chosen.length > 0 && (
            <div className="space-y-2" role="group" aria-labelledby="chosen-themes">
              <h2 id="chosen-themes" className="text-sm font-medium text-muted">
                {chosen.length > 1 ? "Commanders for all of these" : "Theme"}
              </h2>
              <ul className="flex flex-wrap gap-2">
                {chosen.map((t) => (
                  <li key={t}>
                    <Link
                      href={themeHref(joinThemes(chosen.filter((x) => x !== t)))}
                      aria-label={`Remove ${themeLabel(t)}`}
                      className="inline-flex min-h-11 items-center rounded-full border border-accent bg-panel px-4 text-sm font-medium"
                    >
                      {themeLabel(t)} <span aria-hidden className="ml-1.5 text-muted">×</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {chosen.length < MAX_THEMES ? (
            <CommanderThemePicker key={theme ?? ""} value={theme} colors={cp} look={lookQuery} />
          ) : (
            <p className="text-sm text-muted">That&rsquo;s three, the most a mix can have. Remove one to add another.</p>
          )}
          {mixIn.length > 0 && (
            <div className="space-y-2" role="group" aria-labelledby="mix-in">
              <h3 id="mix-in" className="text-sm font-medium text-muted">
                Mix in another
              </h3>
              <ul className="flex flex-wrap gap-2">
                {mixIn.map((t) => (
                  <li key={t.slug}>
                    <Link href={themeHref(joinThemes([...chosen, t.slug]))} className="inline-flex min-h-11 items-center rounded-full border border-line bg-panel px-4 text-sm hover:border-accent">
                      + {t.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {theme && mine && (
            <div className="space-y-2" role="group" aria-labelledby={withLook ? "chosen-look" : undefined} aria-label={withLook ? undefined : "Look"}>
              {withLook && (
                <>
                  <h2 id="chosen-look" className="text-sm font-medium text-muted">
                    Look
                  </h2>
                  <ul className="flex flex-wrap gap-2">
                    <li className="min-w-0 max-w-full">
                      <Link
                        href={themeHref(theme)}
                        aria-label={`Remove the look: ${lookText}`}
                        className="inline-flex min-h-11 max-w-full items-center rounded-full border border-accent bg-panel px-4 text-sm font-medium"
                      >
                        <span className="min-w-0 truncate">{lookText}</span> <span aria-hidden className="ml-1.5 text-muted">×</span>
                      </Link>
                    </li>
                  </ul>
                </>
              )}
              <LookFinder
                key={(lookQuery ?? "") + theme}
                initial={look}
                colours={colors}
                owned={[...mine.looks].map(([id, copies]) => ({ id, copies }))}
                artists={mine.artists}
                folded
                theme={theme}
              />
              {noIndex && <p className="text-sm text-muted">Vibe scores aren’t available right now, so only the other parts of the look count.</p>}
            </div>
          )}
        </div>
      )}

      {!result && ready && <ReadyToBuild list={ready.list} waiting={ready.waiting} />}
      {!result && <RandomCommander />}
      {!result ? (
        <section aria-labelledby="themes" className="space-y-4">
          <div className="space-y-3">
            <h2 id="themes" className="text-lg font-semibold">
              Pick a theme
            </h2>
            <p className="text-sm text-muted">
              You’ll see the commanders you own that suit it first, then popular ones on EDHREC. Then mix in up to two more, like Tokens and Angels. Or pick colours above to see commanders in exactly those colours.
            </p>
            <div className="max-w-xl">
              <CommanderThemePicker colors={cp} />
            </div>
            <Link href={cp ? `/decks/look?colors=${cp}` : "/decks/look"} className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground">
              Or start from a look: a vibe, an artist, full art
              <ChevronIcon />
            </Link>
          </div>
          <ThemeChips title="Popular themes" id="popular-themes" themes={popularThemes(CHIPS)} href={themeHref} />
          <ThemeChips title="Creature types" id="creature-types" themes={popularTypes(CHIPS)} href={themeHref} />
          <details className="group space-y-3">
            <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 text-sm text-muted hover:text-foreground">
              All {fmt(EDHREC_COUNT)} EDHREC themes, A to Z
              <ChevronIcon className="rotate-90 group-open:-rotate-90" />
            </summary>
            <AllThemes href={themeHref} />
          </details>
        </section>
      ) : (
        <div className="space-y-6 lg:grid lg:grid-cols-2 lg:items-start lg:gap-6 lg:space-y-0">
          <CommanderSuggestionSection
            key={`owned|${theme ?? ""}|${cp ?? ""}|${lookQuery ?? ""}`}
            id="owned"
            title="You own"
            initial={result.owned}
            more={result.more.owned}
            list="owned"
            theme={theme}
            colors={cp}
            look={lookQuery}
            empty={
              withLook
                ? `None of your commanders${colors !== undefined ? ` in ${colourName(colors)}` : ""} suit both ${label} and this look yet. The others are a place to start.`
                : `${theme ? `None of your commanders${colors !== undefined ? ` in ${colourName(colors)}` : ""} stand out for ${label} yet.` : `You don’t own a commander in ${label}.`} The popular ones are a place to start.`
            }
          />

          {withLook ? (
            <CommanderSuggestionSection
              key={`popular|${theme ?? ""}|${cp ?? ""}|${lookQuery}`}
              id="popular"
              title="Others for both"
              initial={result.popular}
              more={result.more.popular}
              list="popular"
              theme={theme}
              colors={cp}
              look={lookQuery}
              intro={`You’d need to buy or proxy the commander. The picture is the printing in the look${chosen.length > 1 ? ", and ones that suit every theme come first" : ""}.`}
              empty="No other commander suits both the theme and this look. Try a looser look, another theme, or other colours."
            />
          ) : (
            <CommanderSuggestionSection
              key={`popular|${theme ?? ""}|${cp ?? ""}`}
              id="popular"
              title="Popular on EDHREC"
              initial={result.popular}
              more={result.more.popular}
              list="popular"
              theme={theme}
              colors={cp}
              intro={`You’d need to buy or proxy the commander. Each says how many of your cards would fit${chosen.length > 1 ? ", and ones that suit every theme come first" : ""}.`}
              empty={`No EDHREC suggestions for ${label} right now: EDHREC may be out of reach, or has none for this theme. Your own commanders are ranked by how many of your cards fit.`}
            />
          )}
        </div>
      )}
    </div>
  );
}

function ThemeChips({ title, id, themes, href }: { title: string; id: string; themes: ThemeEntry[]; href: (slug: string) => string }) {
  return (
    <div className="space-y-2" role="group" aria-labelledby={id}>
      <h3 id={id} className="text-sm font-medium text-muted">
        {title}
      </h3>
      <ul className="flex flex-wrap gap-2">
        {themes.map((t) => (
          <li key={t.slug}>
            <Link href={href(t.slug)} className="inline-flex min-h-11 items-center rounded-full border border-line bg-panel px-4 text-sm hover:border-accent">
              {t.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** EDHREC's themes (typal ones too), A to Z under each letter: plain links, so it's light on a phone. Rarer creature types are a search away. */
function AllThemes({ href }: { href: (slug: string) => string }) {
  const sorted = THEME_CATALOG.filter((t) => t.decks > 0).sort((a, b) => a.label.localeCompare(b.label));
  const groups = new Map<string, ThemeEntry[]>();
  for (const t of sorted) {
    const letter = /^[a-z]/i.test(t.label) ? t.label[0].toUpperCase() : "#";
    groups.set(letter, [...(groups.get(letter) ?? []), t]);
  }
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-panel p-4">
      {[...groups].map(([letter, list]) => (
        <div key={letter} className="space-y-1">
          <h3 className="text-xs font-semibold text-muted">{letter}</h3>
          <p className="text-sm leading-8">
            {list.map((t, i) => (
              <span key={t.slug}>
                <Link href={href(t.slug)} className="underline-offset-4 hover:text-accent hover:underline">
                  {t.label}
                </Link>
                {i < list.length - 1 && <span className="text-muted"> · </span>}
              </span>
            ))}
          </p>
        </div>
      ))}
    </div>
  );
}
