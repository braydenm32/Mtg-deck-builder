import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, collectionItems } from "@/db/schema";
import { storeScryfallCards } from "@/lib/cards/store";
import { identityWithin, normName } from "@/lib/cards/normalize";
import type { ScryfallCard } from "@/lib/scryfall/client";
import { candidatePool, identitySubsets, ownership, placements } from "@/lib/deck/store";
import { cardRoles } from "@/lib/deck/roles";
import { themeScore } from "@/lib/deck/themes";
import type { EdhrecCard } from "@/lib/edhrec/client";
import { tempDb } from "./helpers";

/*
 * The builder's candidate pool reads only the cards within the commander's colours, and only the
 * columns it uses. It must hold exactly the same cards, with the same details, as reading every
 * legal card in full and checking the colours afterwards (how it worked before).
 */

const WUBRG = ["W", "U", "B", "R", "G"];
const ALL_IDENTITIES = identitySubsets("WUBRG");

let n = 0;
function fake(name: string, ci: string, o: { type?: string; text?: string; rank?: number | null; legal?: string; digital?: boolean } = {}): ScryfallCard {
  n += 1;
  const hex = n.toString(16).padStart(12, "0");
  return {
    object: "card",
    id: `00000000-0000-4000-8000-${hex}`,
    oracle_id: `22222222-0000-4000-8000-${hex}`,
    name,
    lang: "en",
    released_at: "2024-01-01",
    layout: "normal",
    mana_cost: [...ci].map((c) => `{${c}}`).join("") || "{2}",
    cmc: Math.max(1, ci.length),
    type_line: o.type ?? "Creature — Test",
    oracle_text: o.text ?? "",
    colors: [...ci],
    color_identity: [...ci],
    keywords: [],
    legalities: { commander: o.legal ?? "legal" },
    games: o.digital ? ["arena"] : ["paper"],
    set: "tst",
    set_name: "Test Set",
    set_type: "expansion",
    collector_number: String(n),
    rarity: "rare",
    finishes: ["nonfoil"],
    edhrec_rank: o.rank === undefined ? 5000 + n : o.rank,
    prices: { usd: "1.00" },
    image_uris: { small: "s.jpg", normal: "n.jpg" },
  } as unknown as ScryfallCard;
}

// Every colour identity, each with: an owned card, a staple, a theme card, an EDHREC card, a card
// that fits nothing (left out), an illegal card, a digital-only card and a token.
const CARDS: ScryfallCard[] = [];
for (const ci of ALL_IDENTITIES) {
  const tag = ci || "C";
  CARDS.push(
    fake(`Owned ${tag}`, ci, { text: "Draw a card." }),
    fake(`Staple ${tag}`, ci, { rank: 100, text: "Destroy target creature." }),
    fake(`Theme ${tag}`, ci, { text: "Whenever a creature you control dies, each opponent loses 1 life.", rank: null }),
    fake(`Edhrec ${tag}`, ci, { rank: 20000 }),
    fake(`Nothing ${tag}`, ci, { rank: 30000 }),
    fake(`Banned ${tag}`, ci, { legal: "banned", rank: 50 }),
    fake(`Digital ${tag}`, ci, { digital: true, rank: 60 }),
    fake(`Token ${tag}`, ci, { type: "Token Creature — Spirit", rank: 70 }),
  );
}
const byName = (name: string) => CARDS.find((c) => c.name === name)!;

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await tempDb());
  await storeScryfallCards(db, CARDS);
  // `paper` is worked out after a full card download; set it here for the digital-only ones.
  await db.update(cards).set({ paper: false }).where(like(cards.name, "Digital %"));
  for (const c of CARDS.filter((x) => x.name.startsWith("Owned ") || x.name.startsWith("Banned W")))
    await db.insert(collectionItems).values({ printingId: c.id, oracleId: c.oracle_id!, quantity: 2, source: "manual", addedAt: new Date().toISOString() });
});
afterAll(() => cleanup());

/** The pool as it was worked out before: every legal paper card with every column, colours checked in code. */
async function poolBefore(identity: string, excludeIds: string[], opts: { theme?: string; edhrec?: EdhrecCard[]; include?: string[] }) {
  const include = new Set(opts.include ?? []);
  const exclude = new Set(excludeIds);
  const rows = (await db.select().from(cards)).filter((c) => (c.legalCommander === "legal" && c.paper) || include.has(c.oracleId));
  const own = await ownership(db);
  const { byCard } = await placements(db);
  const edhrec = new Map((opts.edhrec ?? []).map((e) => [normName(e.name), e]));
  const out = [];
  for (const c of rows) {
    const forced = include.has(c.oracleId);
    if (exclude.has(c.oracleId) || (!forced && !identityWithin(c.colorIdentity, identity))) continue;
    if (!forced && /^(Token|Card|Emblem)\b/.test(c.typeLine)) continue;
    const o = own.get(c.oracleId);
    const e = edhrec.get(c.normName) ?? edhrec.get(c.normFrontName);
    const theme = themeScore({ name: c.name, typeLine: c.typeLine, oracleText: c.oracleText, keywords: c.keywords }, opts.theme);
    const staple = c.edhrecRank !== null && c.edhrecRank <= 1500;
    if (!forced && !o && !e && theme < 0.5 && !staple) continue;
    out.push({
      oracleId: c.oracleId,
      name: c.name,
      typeLine: c.typeLine,
      oracleText: c.oracleText,
      manaCost: c.manaCost,
      cmc: c.cmc,
      colorIdentity: c.colorIdentity,
      edhrecRank: c.edhrecRank,
      priceUsd: c.priceUsd,
      gameChanger: c.gameChanger,
      owned: o?.owned ?? 0,
      available: Math.max(0, (o?.owned ?? 0) - (byCard.get(c.oracleId)?.copies ?? 0)),
      usedIn: byCard.get(c.oracleId)?.decks.map((d) => d.name),
      edhrec: e ? { synergy: e.synergy, inclusion: e.inclusion } : undefined,
      roles: cardRoles(c),
      theme,
      anyNumber: /a deck can have any number of cards named/i.test(c.oracleText),
    });
  }
  return out;
}

const sorted = <T extends { oracleId: string }>(list: T[]) => [...list].sort((a, b) => a.oracleId.localeCompare(b.oracleId));

describe("candidate pool", () => {
  it("lists every identity within a commander's colours, in the order they're stored", () => {
    expect(identitySubsets("")).toEqual([""]);
    expect(identitySubsets("WB").sort()).toEqual(["", "B", "W", "WB"]);
    expect(identitySubsets("WUBRG")).toHaveLength(32);
    // Each is in WUBRG order, as card rows store them (colorString).
    for (const s of identitySubsets("GRBUW")) expect(s).toBe(WUBRG.filter((c) => s.includes(c)).join(""));
  });

  for (const identity of ["", "B", "WB", "UBR", "WUBG", "WUBRG"]) {
    it(`holds exactly the cards it held before for a ${identity || "colourless"} commander`, async () => {
      const opts = {
        theme: "aristocrats",
        edhrec: [{ name: `Edhrec ${identity.slice(0, 1) || "C"}`, synergy: 0.3, inclusion: 0.4, numDecks: 10 }] as EdhrecCard[],
        // Locked cards come in whatever their colour or legality.
        include: [byName("Banned R").oracle_id!, byName("Token WUBRG").oracle_id!, byName(`Owned ${identity || "C"}`).oracle_id!],
      };
      const exclude = [byName(`Staple ${identity || "C"}`).oracle_id!];
      const now = await candidatePool(db, identity, exclude, opts);
      const before = await poolBefore(identity, exclude, opts);
      expect(now.length).toBeGreaterThan(3);
      expect(sorted(now)).toEqual(sorted(before));
    });
  }

  it("leaves out off-colour, illegal, digital-only and token cards unless they're locked in", async () => {
    const pool = await candidatePool(db, "B", [], {});
    const names = new Set(pool.map((c) => c.name));
    expect(names.has("Owned B")).toBe(true);
    expect(names.has("Owned C")).toBe(true);
    expect(names.has("Staple B")).toBe(true);
    for (const out of ["Owned W", "Owned WB", "Banned B", "Digital B", "Token B", "Nothing B"]) expect([out, names.has(out)]).toEqual([out, false]);
  });
});
