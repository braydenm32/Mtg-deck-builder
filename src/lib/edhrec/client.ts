import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { edhrecCache } from "@/db/schema";
import { refreshInBackground } from "@/lib/background";
import { USER_AGENT } from "@/lib/scryfall/client";
import type { Bracket } from "@/lib/deck/bracket";
import { summarizePage } from "@/lib/deck/typical";

/**
 * EDHREC's public JSON pages (json.edhrec.com). There is no official API and EDHREC's terms
 * restrict automated access; Brayden confirmed on 2026-11-16 that permission is fine for this
 * personal app. We still keep use polite and easy to switch off:
 * - only fetched when you open or build a deck, never crawled
 * - cached in SQLite for 7 days (404s too); an older copy is shown while a new one is fetched
 *   in the background
 * - at most one request per second, and none waits more than 8 seconds
 * - EDHREC_ENABLED=false turns it off; everything falls back to Scryfall data
 */
const BASE = "https://json.edhrec.com/pages";
const TTL_MS = 7 * 24 * 3600 * 1000;
const GAP_MS = 1000;
/** A page waits at most this long for EDHREC, then carries on without it (or with a stale copy). */
const TIMEOUT_MS = 8000;

export function edhrecEnabled(): boolean {
  return (process.env.EDHREC_ENABLED ?? "true").toLowerCase() !== "false";
}

/** EDHREC URL slug for a card name: "Korvold, Fae-Cursed King" -> "korvold-fae-cursed-king". Uses the front face. */
export function edhrecSlug(name: string): string {
  const front = name.split(" // ")[0];
  return front
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’"!,.:?()]/g, "")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9+]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** EDHREC orders partner pairs alphabetically by slug. */
export function commanderSlug(name: string, partner?: string): string {
  const slugs = [edhrecSlug(name), ...(partner ? [edhrecSlug(partner)] : [])].sort();
  return slugs.join("-");
}

let nextSlot = 0;
async function politeFetch(url: string): Promise<Response> {
  const wait = nextSlot - Date.now();
  nextSlot = Math.max(Date.now(), nextSlot) + GAP_MS;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  return fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/**
 * Fetch a page path (e.g. "commanders/korvold-fae-cursed-king") through the cache. Returns undefined
 * on 404/disabled/error. A copy older than a week is still used straight away, and EDHREC is asked
 * for a new one after the response has gone out, so a page only waits on EDHREC for a page it has
 * never seen.
 */
export async function edhrecPage(db: Db, path: string, opts: { fetchImpl?: typeof politeFetch } = {}): Promise<unknown | undefined> {
  const [cached] = await db.select().from(edhrecCache).where(eq(edhrecCache.key, path));
  const fresh = cached && Date.now() - Date.parse(cached.fetchedAt) < TTL_MS;
  if (fresh) return cached.status === 200 ? JSON.parse(cached.json) : undefined;
  if (!edhrecEnabled()) return cached?.status === 200 ? JSON.parse(cached.json) : undefined;
  if (cached?.status === 200 && refreshInBackground(`edhrec:${path}`, () => fetchPage(db, path, opts, cached))) return JSON.parse(cached.json);
  return fetchPage(db, path, opts, cached);
}

async function fetchPage(db: Db, path: string, opts: { fetchImpl?: typeof politeFetch }, cached: { json: string; status: number } | undefined): Promise<unknown | undefined> {
  try {
    const res = await (opts.fetchImpl ?? politeFetch)(`${BASE}/${path}.json`);
    // EDHREC answers unknown pages with 403 from its CDN or 404.
    if (res.status === 404 || res.status === 403) {
      await save(db, path, "null", res.status);
      return undefined;
    }
    if (!res.ok) throw new Error(`EDHREC ${res.status}`);
    const text = await res.text();
    const json = JSON.parse(text);
    // A redirect page ({ redirect: "/commanders/..." }) means another slug; follow once.
    if (json && typeof json === "object" && "redirect" in json && typeof json.redirect === "string") {
      const target = json.redirect.replace(/^\/+/, "").replace(/\.json$/, "");
      if (target && target !== path) return edhrecPage(db, target, opts);
    }
    await save(db, path, text, 200);
    return json;
  } catch {
    // Network trouble: use a stale copy if we have one.
    return cached?.status === 200 ? JSON.parse(cached.json) : undefined;
  }
}

async function save(db: Db, key: string, json: string, status: number) {
  const fetchedAt = new Date().toISOString();
  // A commander page keeps its few numbers beside it, to be read many at once (src/lib/deck/typical.ts).
  const summary = status === 200 && key.startsWith("commanders/") ? (summarizePage(JSON.parse(json)) ?? null) : null;
  await db
    .insert(edhrecCache)
    .values({ key, json, fetchedAt, status, summary })
    .onConflictDoUpdate({ target: edhrecCache.key, set: { json, fetchedAt, status, summary } });
}

/**
 * Fetch a page after the response has gone out, when it isn't cached or is a week old, then call
 * `done` (with whether a new copy was saved). Nothing waits on it. False where nothing can run after
 * a response, or EDHREC is switched off.
 */
export function warmPage(db: Db, path: string, done?: (saved: boolean) => Promise<unknown>, opts: { fetchImpl?: typeof politeFetch } = {}): boolean {
  if (!edhrecEnabled()) return false;
  return refreshInBackground(`edhrec:${path}`, async () => {
    // Not the page itself (it's large): a network error then saves nothing, and the old copy stays.
    const [cached] = await db.select({ fetchedAt: edhrecCache.fetchedAt }).from(edhrecCache).where(eq(edhrecCache.key, path));
    if (cached && Date.now() - Date.parse(cached.fetchedAt) < TTL_MS) return;
    const page = await fetchPage(db, path, opts, undefined);
    await done?.(page !== undefined);
  });
}

/**
 * The cached copy only, for a page that must not wait: a missing or week-old copy is fetched after
 * the response has gone out, so the next visit has it.
 */
export async function edhrecCached(db: Db, path: string, opts: { fetchImpl?: typeof politeFetch } = {}): Promise<unknown | undefined> {
  const [cached] = await db.select().from(edhrecCache).where(eq(edhrecCache.key, path));
  const fresh = cached && Date.now() - Date.parse(cached.fetchedAt) < TTL_MS;
  if (!fresh && edhrecEnabled()) refreshInBackground(`edhrec:${path}`, () => fetchPage(db, path, opts, cached));
  return cached?.status === 200 ? JSON.parse(cached.json) : undefined;
}

export type EdhrecCard = {
  scryfallId?: string;
  name: string;
  /** -1..1: how much more often this card is played with the commander than in decks of its colours. */
  synergy: number;
  /** 0..1: share of the commander's (or theme's) decks that play it. */
  inclusion: number;
  /**
   * How many times likelier the commander's decks are to play it than other decks of its colours (1 =
   * no more likely). EDHREC's main number since 1 October 2026, in place of synergy, which leaned
   * towards cards popular everywhere. Absent on older cached pages.
   */
  lift?: number;
  numDecks: number;
  /** EDHREC list it came from: "topcards", "creatures", "lands", "highsynergycards"... */
  list: string;
};

export type EdhrecTheme = { slug: string; label: string; count: number };

export type EdhrecCommanderPage = {
  numDecks: number;
  /** 0..4: how much EDHREC's players dislike playing against this commander (its "salt score"). */
  salt: number | null;
  themes: EdhrecTheme[];
  cards: EdhrecCard[];
  /** Lands in the average deck on this page, when EDHREC gives it. */
  lands?: number;
  /** EDHREC's popular combos for this commander that are just two named cards, as card names. */
  twoCardCombos?: string[][];
  /** The bracket page this came from ("upgraded" for Bracket 3), when it isn't the all-brackets page. */
  bracketPage?: string;
};

type RawCardview = { id?: string; name: string; synergy?: number; lift?: number; num_decks?: number; potential_decks?: number; inclusion?: number };
type RawPage = {
  land?: number;
  panels?: { taglinks?: { slug: string; value: string; count: number }[]; combocounts?: { value?: string }[] };
  container?: { json_dict?: { card?: { num_decks?: number; salt?: number }; cardlists?: { tag?: string; header?: string; cardviews: RawCardview[] }[] } };
};

export function parseCommanderPage(raw: unknown): EdhrecCommanderPage | undefined {
  const page = raw as RawPage | undefined;
  const dict = page?.container?.json_dict;
  if (!dict?.cardlists) return undefined;
  const byName = new Map<string, EdhrecCard>();
  for (const list of dict.cardlists) {
    for (const cv of list.cardviews ?? []) {
      if (!cv?.name || byName.has(cv.name)) continue;
      const potential = cv.potential_decks ?? 0;
      byName.set(cv.name, {
        scryfallId: cv.id,
        name: cv.name,
        synergy: cv.synergy ?? 0,
        ...(typeof cv.lift === "number" && Number.isFinite(cv.lift) ? { lift: cv.lift } : {}),
        inclusion: potential > 0 ? (cv.num_decks ?? 0) / potential : (cv.inclusion ?? 0) / 100,
        numDecks: cv.num_decks ?? 0,
        list: list.tag ?? list.header ?? "",
      });
    }
  }
  return {
    numDecks: dict.card?.num_decks ?? 0,
    salt: typeof dict.card?.salt === "number" ? dict.card.salt : null,
    themes: (page?.panels?.taglinks ?? []).map((t) => ({ slug: t.slug, label: t.value, count: t.count })),
    cards: [...byName.values()],
    ...(typeof page?.land === "number" && page.land > 0 ? { lands: page.land } : {}),
    twoCardCombos: (page?.panels?.combocounts ?? [])
      .map((c) => (c.value ?? "").split(" + ").map((n) => n.trim()))
      .filter((names) => names.length === 2 && names.every(Boolean)),
  };
}

export type EdhrecTagPage = {
  commanders: { scryfallId?: string; name: string; numDecks: number }[];
  cards: EdhrecCard[];
};

export function parseTagPage(raw: unknown): EdhrecTagPage | undefined {
  const page = raw as RawPage | undefined;
  const lists = page?.container?.json_dict?.cardlists;
  if (!lists) return undefined;
  const commanders: EdhrecTagPage["commanders"] = [];
  const seen = new Set<string>();
  const cardLists: typeof lists = [];
  for (const l of lists) {
    if (/commanders$/.test(l.tag ?? "")) {
      for (const cv of l.cardviews) {
        if (seen.has(cv.name)) continue;
        seen.add(cv.name);
        commanders.push({ scryfallId: cv.id, name: cv.name, numDecks: cv.num_decks ?? 0 });
      }
    } else cardLists.push(l);
  }
  const cards = parseCommanderPage({ container: { json_dict: { cardlists: cardLists } } })?.cards ?? [];
  return { commanders, cards };
}

/**
 * EDHREC's commander pages built from one bracket's decks only, by the app's target bracket. EDHREC
 * still uses its pre-December 2026 names: Bracket 3 (Clash) matches "upgraded"; the new Bracket 4
 * (High-Power) is closest to "optimized"; Bracket 5 (Unlimited) spans "optimized" and "cedh", so it
 * uses the all-brackets page.
 */
export const BRACKET_PAGE: Record<Bracket, string | undefined> = { 1: "exhibition", 2: "core", 3: "upgraded", 4: "optimized", 5: undefined };
/** A bracket page built from fewer decks than this is too thin to trust; the all-brackets page is used. */
export const MIN_BRACKET_DECKS = 150;

/** The page path for a commander, theme and bracket page: EDHREC wants the bracket before the theme. */
export function commanderPath(slug: string, theme?: string | null, bracketPage?: string): string {
  return ["commanders", slug, bracketPage, theme].filter(Boolean).join("/");
}

/**
 * Commander page, optionally narrowed to a theme and to the decks of one bracket. The bracket page is
 * only used when it's already cached (a missing one is fetched after the response, for next time), so
 * nothing waits on it; otherwise, or when it has too few decks, the all-brackets page.
 */
export async function commanderData(db: Db, commander: string, opts: { partner?: string; theme?: string | null; bracket?: Bracket } = {}) {
  const slug = commanderSlug(commander, opts.partner);
  const tier = opts.bracket ? BRACKET_PAGE[opts.bracket] : undefined;
  const [byBracket, all] = await Promise.all([
    tier ? edhrecCached(db, commanderPath(slug, opts.theme, tier)).then(parseCommanderPage) : undefined,
    edhrecPage(db, commanderPath(slug, opts.theme)),
  ]);
  if (byBracket && byBracket.numDecks >= MIN_BRACKET_DECKS && byBracket.cards.length) return { ...byBracket, bracketPage: tier };
  return parseCommanderPage(all);
}

/**
 * Ask for a commander's bracket page after the response (when it isn't cached or is a week old), so
 * a build soon after finds it cached. Nothing waits on it. False where nothing can run after a response.
 */
export function warmBracketPage(db: Db, commander: string, bracket: Bracket, opts: { partner?: string; theme?: string | null; fetchImpl?: typeof politeFetch } = {}): boolean {
  const tier = BRACKET_PAGE[bracket];
  if (!tier || !edhrecEnabled()) return false;
  const path = commanderPath(commanderSlug(commander, opts.partner), opts.theme, tier);
  return refreshInBackground(`edhrec:${path}`, async () => {
    const [cached] = await db.select().from(edhrecCache).where(eq(edhrecCache.key, path));
    if (cached && Date.now() - Date.parse(cached.fetchedAt) < TTL_MS) return;
    await fetchPage(db, path, { fetchImpl: opts.fetchImpl }, cached);
  });
}

export async function themeData(db: Db, theme: string) {
  return parseTagPage(await edhrecPage(db, `tags/${theme}`));
}
