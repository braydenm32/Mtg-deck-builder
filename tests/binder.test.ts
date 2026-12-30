import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems, printings } from "@/db/schema";
import { binderPages, colourOrder, isFavouriteTag, pageWords, sortBinder, type BinderCard } from "@/lib/collection/binder";
import { binderCards, favouriteCards } from "@/lib/collection/binder-data";
import { parseFilters, queryCollection } from "@/lib/collection/query";
import { addCards } from "@/lib/collection/service";
import { chooseView } from "@/lib/view-pref";
import { eq } from "drizzle-orm";
import { seededDb } from "./helpers";

const card = (over: Partial<BinderCard> & { name: string }): BinderCard => ({ id: 1, oracleId: over.name, image: null, quantity: 1, foil: false, colour: 6, set: "2024-01-01|tst|00001", price: null, ...over });

describe("binder pages", () => {
  it("puts colours in binder order: white to green, gold, colourless, then lands", () => {
    expect(["W", "U", "B", "R", "G"].map((c) => colourOrder(c, "Creature — Elf"))).toEqual([0, 1, 2, 3, 4]);
    expect(colourOrder("UB", "Instant")).toBe(5);
    expect(colourOrder("", "Artifact")).toBe(6);
    expect(colourOrder("", "Basic Land — Forest")).toBe(7);
    // A spell with a land on its back sorts as the spell.
    expect(colourOrder("G", "Sorcery // Land")).toBe(4);
  });

  it("sorts by colour, set, name or value, with names breaking ties", () => {
    const cards = [
      card({ id: 1, name: "Zap", colour: 3, set: "2020-01-01|aaa|00010", price: 1 }),
      card({ id: 2, name: "Angel", colour: 0, set: "2024-08-02|blb|00042", price: 20 }),
      card({ id: 3, name: "Bolt", colour: 3, set: "2024-08-02|blb|00007", price: null }),
      card({ id: 4, name: "Forest", colour: 7, set: "2020-01-01|aaa|00002", price: 0.1 }),
    ];
    const names = (sort: Parameters<typeof sortBinder>[1]) => sortBinder(cards, sort).map((c) => c.name);
    expect(names("colour")).toEqual(["Angel", "Bolt", "Zap", "Forest"]);
    // Newest set first, by collector number inside it.
    expect(names("set")).toEqual(["Bolt", "Angel", "Forest", "Zap"]);
    expect(names("name")).toEqual(["Angel", "Bolt", "Forest", "Zap"]);
    // Dearest first; a card with no price goes last.
    expect(names("value")).toEqual(["Angel", "Zap", "Forest", "Bolt"]);
    expect(cards.map((c) => c.name)).toEqual(["Zap", "Angel", "Bolt", "Forest"]);
  });

  it("deals nine to a page and says where you are", () => {
    const pages = binderPages(Array.from({ length: 20 }, (_, i) => i));
    expect(pages.map((p) => p.length)).toEqual([9, 9, 2]);
    expect(binderPages([])).toEqual([]);
    expect(pageWords(1, 1, 3)).toBe("Page 1 of 3");
    expect(pageWords(1, 2, 3)).toBe("Pages 1 and 2 of 3");
    // An open binder on its last, single page.
    expect(pageWords(3, 2, 3)).toBe("Page 3 of 3");
  });

  it("remembers the order per device, and the address wins", () => {
    expect(chooseView("binder", undefined, undefined)).toBe("colour");
    expect(chooseView("binder", undefined, "set")).toBe("set");
    expect(chooseView("binder", "value", "set")).toBe("value");
    expect(chooseView("binder", "sideways", "upside-down")).toBe("colour");
  });
});

describe("a place's cards and the favourites shelf", () => {
  let db: Db;
  let cleanup: () => void;
  beforeEach(async () => {
    ({ db, cleanup } = await seededDb());
    // Six different cards, each its own stack, in no box yet.
    const some = (await db.select({ id: printings.id, oracleId: printings.oracleId }).from(printings)).filter((p, i, all) => all.findIndex((x) => x.oracleId === p.oracleId) === i).slice(0, 6);
    for (const p of some) await addCards(db, [{ identity: { scryfallId: p.id }, quantity: 1, finish: "nonfoil", location: "" }], { source: "manual" });
  });
  afterEach(() => cleanup());

  it("reads one place's cards with what each sort needs", async () => {
    const all = await db.select().from(collectionItems);
    expect(all.length).toBeGreaterThan(2);
    const [a, b] = all;
    await db.update(collectionItems).set({ location: "Binder 1", quantity: 3, finish: "foil" }).where(eq(collectionItems.id, a.id));
    await db.update(collectionItems).set({ location: "Binder 1" }).where(eq(collectionItems.id, b.id));
    const cards = await binderCards(db, "Binder 1");
    expect(cards.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
    const first = cards.find((c) => c.id === a.id)!;
    expect(first).toMatchObject({ quantity: 3, foil: true, oracleId: a.oracleId });
    expect(first.set).toMatch(/^\d{4}-\d{2}-\d{2}\|\w+\|/);
    expect(cards.map((c) => c.name)).toEqual([...cards.map((c) => c.name)].sort((x, y) => x.localeCompare(y)));
    expect(await binderCards(db, "No such box")).toEqual([]);
    expect(await binderCards(db, "")).toEqual([]);
  });

  it("puts tagged copies on the shelf, and finds them with is:favourite", async () => {
    const [a, b, c] = await db.select().from(collectionItems);
    expect(await favouriteCards(db)).toEqual([]);
    await db.update(collectionItems).set({ tags: ["cube", "favourite"] }).where(eq(collectionItems.id, a.id));
    await db.update(collectionItems).set({ tags: ["Favorite"] }).where(eq(collectionItems.id, b.id));
    await db.update(collectionItems).set({ tags: ["trade"] }).where(eq(collectionItems.id, c.id));
    const shelf = await favouriteCards(db);
    expect(shelf.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    const found = await queryCollection(db, parseFilters({ q: "is:favourite" }));
    expect(found.cards.map((x) => x.oracleId).sort()).toEqual([...new Set([a.oracleId, b.oracleId])].sort());
    expect((await queryCollection(db, parseFilters({ q: "is:fav" }))).totals.unique).toBe(found.totals.unique);
    expect(isFavouriteTag(" Favourite ")).toBe(true);
    expect(isFavouriteTag("trade")).toBe(false);
  });
});
