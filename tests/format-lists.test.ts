import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, meta } from "@/db/schema";
import { checkFormatLists } from "@/lib/cards/format-lists";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { tempDb } from "./helpers";

let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
});
afterEach(() => cleanup());

const DAY = 86_400_000;
const t0 = Date.parse("2026-12-14T23:00:00Z");

async function addCard(oracleId: string, name: string, gameChanger: boolean, legalCommander: string, custom = false) {
  await db.insert(cards).values({ oracleId, name, normName: name.toLowerCase(), normFrontName: name.toLowerCase(), gameChanger, legalCommander, custom, updatedAt: "2026-12-01" });
}

const scry = (oracle_id: string, name: string, game_changer: boolean, commander: string) =>
  ({ object: "card", oracle_id, name, game_changer, legalities: { commander } }) as unknown as ScryfallCard;

async function flags(oracleId: string) {
  const [r] = await db.select({ gc: cards.gameChanger, legal: cards.legalCommander }).from(cards).where(eq(cards.oracleId, oracleId));
  return r;
}

describe("daily banned list and Game Changer check", () => {
  it("applies the December 14, 2026 changes, trusting each card over a lagging search", async () => {
    await addCard("gris", "Griselbrand", false, "banned");
    await addCard("sphinx", "Consecrated Sphinx", true, "legal");
    await addCard("entomb", "Entomb", false, "legal");
    await addCard("iona", "Iona, Shield of Emeria", false, "banned");
    await addCard("rhystic", "Rhystic Study", true, "legal");
    await addCard("mine", "My Custom Card", true, "legal", true);

    const now = {
      gris: scry("gris", "Griselbrand", true, "legal"),
      sphinx: scry("sphinx", "Consecrated Sphinx", false, "legal"),
      entomb: scry("entomb", "Entomb", true, "legal"),
      iona: scry("iona", "Iona, Shield of Emeria", false, "banned"),
      rhystic: scry("rhystic", "Rhystic Study", true, "legal"),
    };
    // The banned search still lists Griselbrand (stale); the Game Changer search is current.
    const search = async (q: string) => (q === "is:gamechanger" ? [now.gris, now.entomb, now.rhystic] : [now.iona, { ...now.gris, legalities: { commander: "banned" } } as ScryfallCard]);
    const asked: string[][] = [];
    const collection = async (ids: string[]) => (asked.push(ids), ids.map((id) => now[id as keyof typeof now]).filter(Boolean));

    const r = await checkFormatLists(db, { search, collection, now: t0 });
    expect("changed" in r && r.changed.map((c) => c.name).sort()).toEqual(["Consecrated Sphinx", "Entomb", "Griselbrand"]);
    // Consecrated Sphinx left both searches; the database still flagged it, so it was looked at too.
    expect(asked[0]).toContain("sphinx");
    expect(await flags("gris")).toEqual({ gc: true, legal: "legal" });
    expect(await flags("sphinx")).toEqual({ gc: false, legal: "legal" });
    expect(await flags("entomb")).toEqual({ gc: true, legal: "legal" });
    expect(await flags("iona")).toEqual({ gc: false, legal: "banned" });
    // Your own cards are left alone.
    expect(await flags("mine")).toEqual({ gc: true, legal: "legal" });

    const [saved] = await db.select().from(meta).where(eq(meta.key, "format-lists"));
    expect(JSON.parse(saved.value)).toMatchObject({ gameChangers: expect.arrayContaining(["gris", "entomb", "rhystic"]), banned: ["iona"] });
  });

  it("runs once a day, and later reads only the saved lists plus the searches", async () => {
    await addCard("a", "Card A", true, "legal");
    await addCard("b", "Card B", false, "legal");
    let current = { a: scry("a", "Card A", true, "legal"), b: scry("b", "Card B", false, "legal") };
    const search = async (q: string) => (q === "is:gamechanger" ? Object.values(current).filter((c) => c.game_changer) : Object.values(current).filter((c) => c.legalities.commander === "banned"));
    const collection = async (ids: string[]) => ids.map((id) => current[id as keyof typeof current]);

    expect(await checkFormatLists(db, { search, collection, now: t0 })).toEqual({ changed: [], checked: 1 });
    // The cron's later calls that night do nothing.
    expect(await checkFormatLists(db, { search, collection, now: t0 + 2 * 3600_000 })).toEqual({ skipped: true });

    // Next day: A comes off the list and B is banned.
    current = { a: scry("a", "Card A", false, "legal"), b: scry("b", "Card B", false, "banned") };
    const r = await checkFormatLists(db, { search, collection, now: t0 + DAY });
    expect(r).toEqual({
      changed: expect.arrayContaining([
        { oracleId: "a", name: "Card A", gameChanger: false },
        { oracleId: "b", name: "Card B", legalCommander: "banned" },
      ]),
      checked: 2,
    });
    expect(await flags("a")).toEqual({ gc: false, legal: "legal" });
    expect(await flags("b")).toEqual({ gc: false, legal: "banned" });

    // Unbanned the day after: B was on the saved list, so it's checked even though no search finds it.
    current = { a: scry("a", "Card A", false, "legal"), b: scry("b", "Card B", false, "legal") };
    await checkFormatLists(db, { search, collection, now: t0 + 2 * DAY });
    expect(await flags("b")).toEqual({ gc: false, legal: "legal" });
  });
});
