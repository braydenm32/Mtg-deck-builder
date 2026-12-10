import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { meta, printings } from "@/db/schema";
import { scryfallFetch } from "@/lib/scryfall/client";

/*
 * Spotting new sets. Scryfall's set list is one small request; the daily check compares it with the
 * sets already seen and asks the database (one indexed lookup per new set code) whether their cards
 * are in. A set Scryfall lists whose cards we don't have yet means: download the cards now. Scryfall
 * adds a set with its first previews, weeks before release.
 *
 * A set whose cards still haven't arrived after GIVE_UP_DAYS (one that never makes it into the bulk
 * download) stops asking, so it can't cause a download every day.
 *
 * Cards previewed after a set first shows up come with the weekly download, and the whole set comes
 * on its release day (releasedSince).
 */

const KEY = "scryfall:sets";
const GIVE_UP_DAYS = 3;

type ScryfallSet = { code: string; name: string; card_count: number; digital: boolean; released_at?: string };
export type SetInfo = { code: string; name: string; releasedAt?: string };
type Seen = { known: string[]; pending: Record<string, string> };

/** Scryfall's paper sets that have cards. */
export async function scryfallSets(): Promise<SetInfo[]> {
  const res = await scryfallFetch<{ data: ScryfallSet[] }>("/sets");
  return res.data.filter((s) => !s.digital && s.card_count > 0).map((s) => ({ code: s.code, name: s.name, releasedAt: s.released_at }));
}

/**
 * Sets released after the card data we hold was published (`lastSync`, Scryfall's time stamp) and
 * no later than today: on release day, download the whole set. Once that day's data is in,
 * `lastSync` is on the release date and the set stops counting.
 */
export function releasedSince(list: SetInfo[], lastSync: string, now = Date.now()): SetInfo[] {
  const held = lastSync.slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  return list.filter((s) => s.releasedAt && s.releasedAt > held && s.releasedAt <= today);
}

async function save(db: Db, seen: Seen) {
  const value = JSON.stringify({ known: [...seen.known].sort(), pending: seen.pending });
  await db.insert(meta).values({ key: KEY, value }).onConflictDoUpdate({ target: meta.key, set: { value } });
}

/**
 * Sets Scryfall lists whose cards aren't in the database yet. The first time, it remembers the
 * current list and reports none. `list` stands in for Scryfall's set list (tests).
 */
export async function newSets(db: Db, list?: SetInfo[], now = Date.now()): Promise<SetInfo[]> {
  const [current, [row]] = await Promise.all([list ?? scryfallSets(), db.select().from(meta).where(eq(meta.key, KEY))]);
  if (!row) {
    await save(db, { known: current.map((s) => s.code), pending: {} });
    return [];
  }
  const seen = JSON.parse(row.value) as Seen;
  const known = new Set(seen.known);
  const pending = { ...seen.pending };
  const out: SetInfo[] = [];
  let changed = false;
  for (const s of current) {
    if (known.has(s.code)) continue;
    const [has] = await db.select({ id: printings.id }).from(printings).where(eq(printings.setCode, s.code)).limit(1);
    const since = pending[s.code];
    if (has || (since && now - Date.parse(since) > GIVE_UP_DAYS * 86_400_000)) {
      known.add(s.code);
      delete pending[s.code];
      changed = true;
    } else {
      if (!since) {
        pending[s.code] = new Date(now).toISOString();
        changed = true;
      }
      out.push(s);
    }
  }
  if (changed) await save(db, { known: [...known], pending });
  return out;
}
