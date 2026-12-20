import { and, eq, inArray, or } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, meta } from "@/db/schema";
import { fetchCollection, scryfallFetch, API_BASE, type ScryfallCard } from "@/lib/scryfall/client";
import { noteCardsChanged } from "./name-cache";
import { oracleIdOf } from "./rows";

/*
 * The Commander banned list and the Game Changers list, checked every day.
 *
 * Both arrive with the card download (Scryfall's `legalities.commander` and `game_changer`), but that
 * runs weekly, so a change Wizards announces (on set dates, four times a year) could take a week to show
 * up. This check is small enough to run daily: two Scryfall searches for the lists as they are now, plus
 * the cards that were on them last time (kept in `meta`, so the database is never scanned), each read
 * fresh with /cards/collection (75 a request). Only rows whose flag really changed are written.
 *
 * The searches only say which cards to look at; each card's own object decides. Search results can
 * trail a change by a day: on 15 Dec 2026, the day after Griselbrand was unbanned, Scryfall's
 * `banned:commander` search still listed it while the card itself already said "legal".
 */

const KEY = "format-lists";
/** The cron calls three times a night; one check a day is plenty. */
const CHECK_EVERY_MS = 20 * 3600_000;

type Saved = { checkedAt: string; gameChangers: string[]; banned: string[] };

export type FormatListChange = { oracleId: string; name: string; gameChanger?: boolean; legalCommander?: string };

export type FormatListDeps = {
  /** Every card a Scryfall search finds (all pages). */
  search?: (query: string) => Promise<ScryfallCard[]>;
  /** Fresh card objects for these oracle IDs. */
  collection?: (oracleIds: string[]) => Promise<ScryfallCard[]>;
  now?: number;
};

async function searchAll(query: string): Promise<ScryfallCard[]> {
  const out: ScryfallCard[] = [];
  let path: string | undefined = `/cards/search?q=${encodeURIComponent(query)}&unique=cards`;
  for (let page = 0; path && page < 10; page++) {
    const res: { data: ScryfallCard[]; has_more?: boolean; next_page?: string } = await scryfallFetch(path);
    out.push(...res.data);
    path = res.has_more && res.next_page?.startsWith(API_BASE) ? res.next_page.slice(API_BASE.length) : undefined;
  }
  return out;
}

async function collectionByOracle(oracleIds: string[]): Promise<ScryfallCard[]> {
  return (await fetchCollection(oracleIds.map((oracle_id) => ({ oracle_id })))).data;
}

async function readSaved(db: Db): Promise<Saved | undefined> {
  const [row] = await db.select().from(meta).where(eq(meta.key, KEY));
  return row ? (JSON.parse(row.value) as Saved) : undefined;
}

/**
 * Bring the database's banned and Game Changer flags up to date with Scryfall. Skips when it ran in
 * the last 20 hours (unless `force`). Returns the cards that changed, or `skipped`.
 */
export async function checkFormatLists(db: Db, opts: FormatListDeps & { force?: boolean } = {}): Promise<{ skipped: true } | { changed: FormatListChange[]; checked: number }> {
  const now = opts.now ?? Date.now();
  const saved = await readSaved(db);
  if (!opts.force && saved && now - Date.parse(saved.checkedAt) < CHECK_EVERY_MS) return { skipped: true };

  const search = opts.search ?? searchAll;
  const [gcNow, bannedNow] = await Promise.all([search("is:gamechanger"), search("banned:commander")]);
  // Last time's lists. The first time there are none yet: one query finds the flagged cards (a one-off
  // scan; every later check reads only the saved IDs).
  const before = saved
    ? [...saved.gameChangers, ...saved.banned]
    : (
        await db
          .select({ oracleId: cards.oracleId })
          .from(cards)
          .where(and(eq(cards.custom, false), or(eq(cards.gameChanger, true), eq(cards.legalCommander, "banned"))))
      ).map((r) => r.oracleId);
  const ids = [...new Set([...gcNow, ...bannedNow].map(oracleIdOf).filter((id): id is string => !!id).concat(before))];

  const fresh = new Map<string, ScryfallCard>();
  for (const c of await (opts.collection ?? collectionByOracle)(ids)) {
    const id = oracleIdOf(c);
    if (id) fresh.set(id, c);
  }

  const changed: FormatListChange[] = [];
  const held = new Map<string, { name: string; gameChanger: boolean; legalCommander: string; custom: boolean }>();
  for (let i = 0; i < ids.length; i += 300) {
    const rows = await db
      .select({ oracleId: cards.oracleId, name: cards.name, gameChanger: cards.gameChanger, legalCommander: cards.legalCommander, custom: cards.custom })
      .from(cards)
      .where(inArray(cards.oracleId, ids.slice(i, i + 300)));
    for (const r of rows) held.set(r.oracleId, r);
  }
  for (const [id, c] of fresh) {
    const row = held.get(id);
    if (!row || row.custom) continue;
    const gameChanger = c.game_changer ?? false;
    const legalCommander = c.legalities?.commander ?? "not_legal";
    if (row.gameChanger === gameChanger && row.legalCommander === legalCommander) continue;
    await db.update(cards).set({ gameChanger, legalCommander }).where(eq(cards.oracleId, id));
    changed.push({
      oracleId: id,
      name: row.name,
      ...(row.gameChanger !== gameChanger ? { gameChanger } : {}),
      ...(row.legalCommander !== legalCommander ? { legalCommander } : {}),
    });
  }
  if (changed.length) await noteCardsChanged(db);

  // What the lists hold now, by the cards' own data; a card Scryfall didn't return keeps what the database says.
  const keep = ids.filter((id) => held.has(id) && !held.get(id)!.custom);
  const next: Saved = {
    checkedAt: new Date(now).toISOString(),
    gameChangers: keep.filter((id) => (fresh.has(id) ? !!fresh.get(id)!.game_changer : held.get(id)!.gameChanger)),
    banned: keep.filter((id) => (fresh.has(id) ? fresh.get(id)!.legalities?.commander === "banned" : held.get(id)!.legalCommander === "banned")),
  };
  const value = JSON.stringify(next);
  await db.insert(meta).values({ key: KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
  return { changed, checked: fresh.size };
}
