import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { decks } from "@/db/schema";
import { addPrinting } from "@/lib/collection/service";
import { ownedTag } from "@/lib/versions";
import { seededDb } from "./helpers";

let db: Db;
let cleanup: () => void;
const SOL = "4cbc6901-6a4a-4d0a-83ea-7eefa3b35021";
beforeEach(async () => ({ db, cleanup } = await seededDb()));
afterEach(() => cleanup());

describe("the owned-cards tag (GET /api/collection/owned)", () => {
  it("stays the same until a copy or a deck changes", async () => {
    const first = await ownedTag(db);
    expect(await ownedTag(db)).toBe(first);
    await addPrinting(db, { scryfallId: SOL, quantity: 1, condition: "NM", location: "" }, { source: "manual" });
    const afterCopy = await ownedTag(db);
    expect(afterCopy).not.toBe(first);
    expect(await ownedTag(db)).toBe(afterCopy);
    await db.insert(decks).values({ name: "D", commanderOracleId: "x", status: "building", createdAt: "t", updatedAt: "t" });
    expect(await ownedTag(db)).not.toBe(afterCopy);
  });
});
