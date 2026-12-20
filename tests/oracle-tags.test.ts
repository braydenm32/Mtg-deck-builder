import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { cards, oracleTags } from "@/db/schema";
import { importCollection } from "@/lib/collection/import";
import { parseFilters, queryCollection } from "@/lib/collection/query";
import { readTags, syncOracleTags, tagCards, tagSlug, type TagObject } from "@/lib/cards/oracle-tags";
import { seededDb } from "./helpers";

const SOL_RING = "6ad8011d-3471-4369-9d68-b264cc027487";
const ELDER = "e3afc704-220f-498f-9eaa-0821b17dc24c";
const BOLT = "4457ed35-7c10-48c8-9776-456485fdf070";
const SEER = "f82a4e85-526d-4456-b700-7760043a31be";
const FIRE_ICE = "ae92942b-919c-4ea9-b693-85fcef765d5a";

/** A small tree shaped like Tagger's: ramp and removal have no cards of their own, only narrower tags. */
const TAGS: TagObject[] = [
  { id: "t-ramp", slug: "ramp", label: "ramp", child_ids: ["t-rock", "t-land"], taggings: [] },
  { id: "t-rock", slug: "mana-rock", label: "mana rock", taggings: [{ oracle_id: SOL_RING }] },
  { id: "t-land", slug: "ramp-land", label: "ramp (land)", taggings: [{ oracle_id: ELDER }] },
  { id: "t-removal", slug: "removal", label: "removal", child_ids: ["t-burn", "t-counter"], taggings: [] },
  { id: "t-burn", slug: "burn-creature", label: "burn (creature)", taggings: [{ oracle_id: BOLT }, { oracle_id: FIRE_ICE }] },
  // Counterspells sit under removal in Tagger, but the app counts them as their own job.
  { id: "t-counter", slug: "counterspell", label: "counterspell", taggings: [{ oracle_id: FIRE_ICE }] },
  { id: "t-sac", slug: "sacrifice-outlet", label: "sacrifice outlet", taggings: [{ oracle_id: SEER }] },
];

let db: Db;
let cleanup: () => void;
beforeAll(async () => {
  ({ db, cleanup } = await seededDb());
  const text = fs.readFileSync(path.join(__dirname, "fixtures", "csv", "manabox.csv"), "utf8");
  await importCollection(db, { text, online: false });
  await importCollection(db, { text: "2 Sakura-Tribe Elder\n1 Lightning Bolt (M10) 146", online: false });
});
afterAll(() => cleanup());

describe("oracle tags", () => {
  it("gives a tag its narrower tags' cards, and each card its own tags and Tagger's jobs", () => {
    const { rows, byCard } = readTags(TAGS);
    const ramp = rows.find((r) => r.slug === "ramp")!;
    expect(ramp.cards).toEqual([SOL_RING, ELDER].sort());
    expect(ramp.size).toBe(2);
    expect(byCard.get(SOL_RING)).toEqual({ tags: ["mana-rock"], roles: ["ramp"] });
    expect(byCard.get(BOLT)?.roles).toEqual(["removal"]);
    // A counterspell is a counter, not removal, as the app's checklist counts it.
    expect(byCard.get(FIRE_ICE)).toEqual({ tags: ["burn-creature", "counterspell"], roles: ["counter"] });
    expect(byCard.get(SEER)?.roles).toEqual([]);
  });

  it("stores tags and cards' tags, and a second refresh of the same file writes nothing", async () => {
    const first = await syncOracleTags(db, { tags: TAGS });
    expect(first).toMatchObject({ tags: 7, cards: 5, written: { tags: 7, cards: 5 } });
    const [ring] = await db.select({ otags: cards.otags, roles: cards.taggerRoles }).from(cards).where(eq(cards.oracleId, SOL_RING));
    expect(ring).toEqual({ otags: ["mana-rock"], roles: ["ramp"] });
    const [seer] = await db.select({ roles: cards.taggerRoles }).from(cards).where(eq(cards.oracleId, SEER));
    expect(seer.roles).toBeNull();

    const again = await syncOracleTags(db, { tags: TAGS });
    expect(again).toMatchObject({ written: { tags: 0, cards: 0 } });
  });

  it("drops tags Scryfall dropped and clears cards no tag names any more", async () => {
    await syncOracleTags(db, { tags: TAGS.filter((t) => t.slug !== "sacrifice-outlet") });
    expect(await db.select().from(oracleTags).where(eq(oracleTags.slug, "sacrifice-outlet"))).toEqual([]);
    const [seer] = await db.select({ otags: cards.otags }).from(cards).where(eq(cards.oracleId, SEER));
    expect(seer.otags).toBeNull();
    await syncOracleTags(db, { tags: TAGS });
  });

  it("reads a tag as typed", async () => {
    expect(tagSlug(" Mass Bounce ")).toBe("mass-bounce");
    expect(tagSlug("mana_rock")).toBe("mana-rock");
    expect((await tagCards(db, "Ramp"))?.cards.sort()).toEqual([SOL_RING, ELDER].sort());
    expect(await tagCards(db, "no-such-tag")).toBeUndefined();
  });

  it("searches the collection with otag:, narrower tags included", async () => {
    const names = async (q: string) => (await queryCollection(db, parseFilters({ q }))).cards.map((c) => c.name);
    expect(await names("otag:ramp")).toEqual(["Sakura-Tribe Elder", "Sol Ring"]);
    expect(await names("otag:mana-rock")).toEqual(["Sol Ring"]);
    expect(await names("otag:ramp -t:artifact")).toEqual(["Sakura-Tribe Elder"]);
    expect(await names("otag:removal")).toEqual(["Lightning Bolt"]);
    expect(await names("otag:nothing-like-this")).toEqual([]);
  });
});
