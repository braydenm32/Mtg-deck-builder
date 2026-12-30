import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { BINDER_MAX, colourOrder, type BinderCard } from "./binder";
import { STACK_PRICE } from "./query";
import { FAVOURITE_STACK } from "./search-syntax";

/** The reads behind binder pages and the favourites shelf (src/lib/collection/binder.ts has the rest). */

const setKey = (releasedAt: string | null, code: string, number: string) => `${releasedAt ?? "0000-00-00"}|${code}|${number.replace(/^\d+/, (d) => d.padStart(5, "0"))}`;

function toCard(r: Record<string, unknown>): BinderCard {
  return {
    id: Number(r.id),
    oracleId: String(r.oracle_id),
    name: String(r.name),
    image: (r.image as string | null) ?? null,
    quantity: Number(r.quantity),
    foil: r.finish !== "nonfoil",
    colour: colourOrder(String(r.colors ?? ""), String(r.type_line ?? "")),
    set: setKey((r.released_at as string | null) ?? null, String(r.set_code ?? ""), String(r.collector_number ?? "")),
    price: r.price == null ? null : Number(r.price),
  };
}

const COLUMNS = sql`ci.id, ci.oracle_id, c.name, c.colors, c.type_line, ci.quantity, ci.finish, p.image_normal AS image, p.released_at, p.set_code, p.collector_number, (${STACK_PRICE}) AS price`;

/** The cards in one box or binder, by name. Reads only that place's rows (collection_location_idx). */
export async function binderCards(db: Db, location: string, limit = BINDER_MAX): Promise<BinderCard[]> {
  if (!location) return [];
  const rows = await db.all<Record<string, unknown>>(sql`
    SELECT ${COLUMNS}
    FROM collection_items ci
    JOIN cards c ON c.oracle_id = ci.oracle_id
    JOIN printings p ON p.id = ci.printing_id
    WHERE ci.location = ${location}
    ORDER BY c.name, ci.id
    LIMIT ${limit}`);
  return rows.map(toCard);
}

/** The favourites shelf: every stack you've marked, by name. Tagged stacks only, as the for-trade list reads them. */
export async function favouriteCards(db: Db, limit = BINDER_MAX): Promise<BinderCard[]> {
  const rows = await db.all<Record<string, unknown>>(sql`
    SELECT ${COLUMNS}
    FROM collection_items ci
    JOIN cards c ON c.oracle_id = ci.oracle_id
    JOIN printings p ON p.id = ci.printing_id
    WHERE ci.tags IS NOT NULL AND ${FAVOURITE_STACK}
    ORDER BY c.name, ci.id
    LIMIT ${limit}`);
  return rows.map(toCard);
}
