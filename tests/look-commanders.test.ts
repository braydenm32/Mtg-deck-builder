import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { collectionItems, vibes } from "@/db/schema";
import { syncCards } from "@/lib/cards/sync";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { commandersForLook } from "@/lib/aesthetic/commanders";
import { lookFromParams, lookHref, lookToParams } from "@/lib/aesthetic/params";
import { readArtIndex, setArtIndexForTest } from "@/lib/vibes/art-index";
import { encodeEmbedding } from "@/lib/vibes/store";
import { tempDb } from "./helpers";
import { makeArtIndex, vec } from "./vibe-helpers";

process.env.EDHREC_ENABLED = "false";

let n = 0;
function printing(name: string, o: { oracle: string; type?: string; ci?: string; full?: boolean }): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  const ci = o.ci ?? "B";
  return {
    object: "card",
    id: `00000000-0000-4000-8000-${hex}`,
    oracle_id: o.oracle,
    name,
    lang: "en",
    released_at: "2024-01-01",
    layout: "normal",
    mana_cost: `{1}{${ci[0]}}`,
    cmc: 2,
    type_line: o.type ?? "Creature — Vampire",
    oracle_text: "",
    colors: [...ci],
    color_identity: [...ci],
    keywords: [],
    legalities: { commander: "legal" },
    set: o.full ? "znr" : "m21",
    set_name: "Test",
    set_type: "expansion",
    collector_number: String(n),
    rarity: "rare",
    finishes: ["nonfoil"],
    edhrec_rank: 1000,
    prices: { usd: "1" },
    image_uris: { small: `s${n}.jpg`, normal: `n${n}.jpg` },
    full_art: !!o.full,
    border_color: "black",
    frame: "2015",
    artist: "Painter",
    illustration_id: `33333333-0000-4000-8000-${hex}`,
  } as unknown as ScryfallCard;
}

const oracle = (i: number) => `22222222-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const LEGEND = "Legendary Creature — Vampire";
const CARDS: ScryfallCard[] = [
  // You own a plain Queen; she also comes full art.
  printing("Vampire Queen", { oracle: oracle(1), type: LEGEND }),
  printing("Vampire Queen", { oracle: oracle(1), type: LEGEND, full: true }),
  // Not owned: a full-art black commander, a plain one, and a full-art red one.
  printing("Night Lord", { oracle: oracle(2), type: LEGEND, full: true }),
  printing("Plain King", { oracle: oracle(3), type: LEGEND }),
  printing("Red Lady", { oracle: oracle(4), type: "Legendary Creature — Human", ci: "R", full: true }),
  ...Array.from({ length: 6 }, (_, i) => printing(`Vampire ${i + 5}`, { oracle: oracle(i + 5), full: i < 4 })),
];
const byName = (name: string, full = false) => CARDS.find((c) => c.name === name && !!c.full_art === full)!;

async function own(db: Db, c: ScryfallCard) {
  await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 1, finish: "nonfoil", source: "manual", addedAt: "2026-12-10", location: "Box" });
}

let db: Db;
let cleanup: () => void;
let dir: string;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "look-cmd-"));
  const file = path.join(dir, "cards.json");
  fs.writeFileSync(file, JSON.stringify(CARDS));
  await syncCards(db, { files: { oracle_cards: file, default_cards: file } });
  await own(db, byName("Vampire Queen"));
  // Full-art copies of Vampire 5..8, plain 9 and 10.
  for (const i of [5, 6, 7, 8]) await own(db, byName(`Vampire ${i}`, true));
  for (const i of [9, 10]) await own(db, byName(`Vampire ${i}`));
});
afterEach(() => {
  cleanup();
  setArtIndexForTest(undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("commanders for a look", () => {
  it("ranks commanders by their own art and your cards in the look, and shows the printing in the look", async () => {
    const r = await commandersForLook(db, { looks: ["fullart"], strength: "strong" });
    expect(r.ownedInLook).toBe(4);
    expect(r.owned.map((c) => c.name)).toEqual(["Vampire Queen"]);
    const queen = r.owned[0];
    expect(queen.artFit).toBe(1);
    expect(queen.copyFits).toBe(false);
    expect(queen.fitting).toBe(4);
    expect(queen.reason).toContain("A printing of it fits (Full art)");
    // The picture is the full-art printing, not the plain one you own.
    expect(queen.imageNormal).toBe(byName("Vampire Queen", true).image_uris!.normal);
    // Others: only commanders whose art is in the look; the black one first (your black cards fit it).
    expect(r.others.map((c) => c.name)).toEqual(["Night Lord", "Red Lady"]);
    expect(r.others[0].fitting).toBe(4);
    expect(r.others[1].fitting).toBe(0);
  });

  it("keeps only the chosen colours, and says when there are more", async () => {
    const red = await commandersForLook(db, { looks: ["fullart"] }, { colors: "R" });
    expect(red.owned).toEqual([]);
    expect(red.others.map((c) => c.name)).toEqual(["Red Lady"]);
    const one = await commandersForLook(db, { looks: ["fullart"] }, { limit: 1 });
    expect(one.others).toHaveLength(1);
    expect(one.moreOthers).toBe(true);
    expect(one.moreOwned).toBe(false);
  });

  it("finds commanders for a vibe from their artwork", async () => {
    // Red Lady's and Vampire 9's artworks are the vibe; everything else points elsewhere.
    const near = new Set([byName("Red Lady", true).illustration_id, byName("Vampire 9").illustration_id]);
    // Fits go by rank over every artwork, so the index needs enough artworks: ten more in the vibe (cards you don't have data for) and a hundred not.
    const filler = Array.from({ length: 110 }, (_, i) => [`44444444-0000-4000-8000-${i.toString(16).padStart(12, "0")}`, oracle(200 + i), i < 10 ? vec(0) : vec(100 + i)] as [string, string, number[]]);
    setArtIndexForTest(
      readArtIndex(makeArtIndex([...CARDS.map((c, i) => [c.illustration_id!, c.oracle_id!, near.has(c.illustration_id) ? vec(0) : vec(2 + i)] as [string, string, number[]]), ...filler])),
    );
    const [v] = await db.insert(vibes).values({ name: "Cosmic", phrase: "cosmic", embedding: encodeEmbedding(Float32Array.from(vec(0))), createdAt: "2026-12-10", updatedAt: "2026-12-10" }).returning();
    const r = await commandersForLook(db, { vibe: { id: v.id, name: v.name } });
    expect(r.others.map((c) => c.name)).toEqual(["Red Lady"]);
    expect(r.others[0].reason).toContain("Its art fits (Cosmic)");
    expect(r.ownedInLook).toBe(1);
    expect(r.owned).toEqual([]);
  });

  it("with a theme as well, keeps only commanders that suit both", async () => {
    const r = await commandersForLook(db, { looks: ["fullart"] }, { theme: "vampires" });
    // Plain King plays Vampires but has no full-art printing; Red Lady is full art but no Vampire.
    expect(r.owned.map((c) => c.name)).toEqual(["Vampire Queen"]);
    expect(r.others.map((c) => c.name)).toEqual(["Night Lord"]);
    expect(r.others[0]).toMatchObject({ fitting: 7, selfFit: 1 });
    expect(r.others[0].reason).toBe("Its art fits (Full art) · plays the theme itself · 7 of your cards fit the theme, 4 in the look too");
    expect(r.owned[0].reason).toContain("6 of your cards fit the theme, 4 in the look too");
    // Another theme: only the full-art Human.
    const humans = await commandersForLook(db, { looks: ["fullart"] }, { theme: "humans" });
    expect(humans.owned).toEqual([]);
    expect(humans.others.map((c) => c.name)).toEqual(["Red Lady"]);
    // A mix: each commander suits one of its themes, and says how many of your cards fit each.
    const mix = await commandersForLook(db, { looks: ["fullart"] }, { theme: "humans+vampires" });
    expect(mix.others.map((c) => [c.name, c.covers])).toEqual([
      ["Night Lord", 1],
      ["Red Lady", 1],
    ]);
    expect(mix.others[0].reason).toContain("7 of your cards fit (0 Humans, 7 Vampires), 4 in the look too");
  });

  it("returns nothing without a look", async () => {
    expect(await commandersForLook(db, { looks: [] })).toMatchObject({ owned: [], others: [], ownedInLook: 0 });
  });
});

describe("a look in the address", () => {
  it("round-trips, and drops anything malformed", () => {
    const look = { looks: ["fullart", "artist:Rebecca Guay"], tags: ["vampire"], vibe: { id: 7, name: "Gothic" }, strength: "strong" as const };
    const p = lookToParams(look);
    expect(p.toString()).toBe("look=fullart&look=artist%3ARebecca+Guay&tag=vampire&vibe=7&strict=strong");
    const sp = { look: p.getAll("look"), tag: p.getAll("tag"), vibe: p.get("vibe")!, strict: p.get("strict")! };
    expect(lookFromParams(sp)).toEqual({ looks: ["fullart", "artist:Rebecca Guay"], tags: ["vampire"], vibeId: 7, strength: "strong" });
    expect(lookFromParams({ tag: ["Bad Tag!", "moon"], vibe: "x", strict: "always" })).toEqual({ looks: [], tags: ["moon"] });
    expect(lookHref("/decks/look", look, { colors: "BR", n: undefined })).toBe("/decks/look?colors=BR&look=fullart&look=artist%3ARebecca+Guay&tag=vampire&vibe=7&strict=strong");
    expect(lookHref("/decks/look", undefined)).toBe("/decks/look");
  });
});
