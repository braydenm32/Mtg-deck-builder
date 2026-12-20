import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, printings } from "@/db/schema";
import { localDay, reprintNews, shortDay } from "@/lib/collection/reprints";
import { seededDb } from "./helpers";

/*
 * Reprint watch: a wanted card with a new printing previewed (dated ahead) or just out says so; a
 * card's first printing, an old reprint, and tokens don't.
 */

let db: Db;
let cleanup: () => void;
const now = new Date("2026-12-20T03:00:00Z");
let base: typeof printings.$inferSelect;
let other: typeof printings.$inferSelect;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  [base, other] = await db.select().from(printings).limit(2);
  await db.update(printings).set({ releasedAt: "2019-06-01" }).where(eq(printings.id, base.id));
});
afterAll(() => cleanup());

const printing = (from: typeof base, id: string, releasedAt: string, setName: string, setType = "commander") =>
  db.insert(printings).values({ ...from, id, releasedAt, setName, setCode: id.slice(-3), setType });

describe("reprint watch", () => {
  it("says when a new printing is coming or just came, and only for a reprint", async () => {
    expect((await reprintNews(db, [base.oracleId], now)).size).toBe(0);
    await printing(base, "00000000-0000-4000-8000-000000000001", "2026-12-01", "Just Out Commander");
    expect((await reprintNews(db, [base.oracleId], now)).get(base.oracleId)).toEqual({ oracleId: base.oracleId, setName: "Just Out Commander", releasedAt: "2026-12-01", coming: false });
    // One coming beats one out; the soonest coming wins.
    await printing(base, "00000000-0000-4000-8000-000000000002", "2027-03-01", "Later Set");
    await printing(base, "00000000-0000-4000-8000-000000000003", "2027-02-05", "Nauctis Commander");
    await printing(base, "00000000-0000-4000-8000-000000000004", "2027-01-10", "Some Tokens", "token");
    expect((await reprintNews(db, [base.oracleId], now)).get(base.oracleId)).toMatchObject({ setName: "Nauctis Commander", coming: true });
    // A card new in a coming set (its first printing) isn't a reprint; an old reprint isn't news.
    const [card] = await db.select({ oracleId: cards.oracleId }).from(cards).where(eq(cards.oracleId, other.oracleId));
    await db.update(printings).set({ releasedAt: "2027-01-20" }).where(eq(printings.id, other.id));
    await printing(other, "00000000-0000-4000-8000-000000000005", "2027-01-20", "Same Day Promo", "promo");
    expect((await reprintNews(db, [card.oracleId], now)).has(card.oracleId)).toBe(false);
    await printing(other, "00000000-0000-4000-8000-000000000006", "2026-10-01", "Long Ago");
    // The Oct printing is the first; Jan's are reprints of it, coming.
    expect((await reprintNews(db, [card.oracleId], now)).get(card.oracleId)).toMatchObject({ coming: true, releasedAt: "2027-01-20" });
  });

  it("dates in Sydney time, short", () => {
    expect(localDay(new Date("2026-12-20T14:00:00Z"))).toBe("2026-12-21");
    expect(shortDay("2027-02-05", now)).toBe("5 Feb");
    expect(shortDay("2029-02-05", now)).toBe("5 Feb 2029");
  });
});
