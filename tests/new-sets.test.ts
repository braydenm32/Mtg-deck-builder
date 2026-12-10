import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { printings } from "@/db/schema";
import { newSets, releasedSince } from "@/lib/cards/new-sets";
import { tempDb } from "./helpers";

let db: Db;
let cleanup: () => void;
beforeEach(async () => {
  ({ db, cleanup } = await tempDb());
});
afterEach(() => cleanup());

const set = (code: string) => ({ code, name: code.toUpperCase() });
const DAY = 86_400_000;

async function addPrinting(code: string) {
  await db.insert(printings).values({ id: `p-${code}`, oracleId: "o", name: "Card", setCode: code, setName: code, collectorNumber: "1", updatedAt: "2026-12-10" });
}

describe("spotting new sets", () => {
  it("remembers the list the first time, then reports a set whose cards aren't in yet", async () => {
    const t = Date.parse("2026-12-10T23:00:00Z");
    expect(await newSets(db, [set("lci"), set("mkm")], t)).toEqual([]);
    expect(await newSets(db, [set("lci"), set("mkm")], t)).toEqual([]);
    // Previews of a new set start: download.
    expect(await newSets(db, [set("lci"), set("mkm"), set("ecl")], t)).toEqual([set("ecl")]);
    // Still missing the next day: ask again.
    expect(await newSets(db, [set("lci"), set("mkm"), set("ecl")], t + DAY)).toEqual([set("ecl")]);
    // The download brought its cards in: known from now on.
    await addPrinting("ecl");
    expect(await newSets(db, [set("lci"), set("mkm"), set("ecl")], t + 2 * DAY)).toEqual([]);
  });

  it("gives up on a set whose cards never arrive, so it can't cause a download every day", async () => {
    const t = Date.parse("2026-12-10T23:00:00Z");
    await newSets(db, [set("lci")], t);
    expect(await newSets(db, [set("lci"), set("odd")], t)).toEqual([set("odd")]);
    expect(await newSets(db, [set("lci"), set("odd")], t + 2 * DAY)).toEqual([set("odd")]);
    expect(await newSets(db, [set("lci"), set("odd")], t + 4 * DAY)).toEqual([]);
    expect(await newSets(db, [set("lci"), set("odd")], t + 5 * DAY)).toEqual([]);
  });

  it("downloads the whole set on its release day, once", () => {
    const list = [
      { code: "lci", name: "LCI", releasedAt: "2023-11-17" },
      { code: "nau", name: "NAU", releasedAt: "2027-02-05" },
      { code: "nac", name: "NAC", releasedAt: "2027-02-05" },
    ];
    // Before release: nothing.
    expect(releasedSince(list, "2027-02-03T22:07:00.000Z", Date.parse("2027-02-04T23:00:00Z"))).toEqual([]);
    // Release day, data from the day before: both of its sets.
    expect(releasedSince(list, "2027-02-04T22:07:00.000Z", Date.parse("2027-02-05T23:00:00Z")).map((s) => s.code)).toEqual(["nau", "nac"]);
    // That evening's data is in: done.
    expect(releasedSince(list, "2027-02-05T22:07:00.000Z", Date.parse("2027-02-06T23:00:00Z"))).toEqual([]);
    // A download missed on release day still happens the day after.
    expect(releasedSince(list, "2027-02-03T22:07:00.000Z", Date.parse("2027-02-06T23:00:00Z")).map((s) => s.code)).toEqual(["nau", "nac"]);
  });
});
