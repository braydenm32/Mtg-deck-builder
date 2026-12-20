import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DIM, readArtIndex } from "@/lib/vibes/art-index";

/*
 * The artwork index the app ships (vibe-data/art-vibes.bin). A workflow rebuilds it every week
 * (.github/workflows/vibe-index.yml) and runs this suite before committing it, so a broken or cut-off
 * file is caught there rather than on the hosted app.
 */
describe("the vibes artwork index", () => {
  const buf = fs.readFileSync(path.join(__dirname, "..", "vibe-data", "art-vibes.bin"));

  it("is whole: its length is exactly what its header says", () => {
    expect(buf.subarray(0, 4).toString("latin1")).toBe("VIB1");
    const n = buf.readUInt32LE(4);
    const d = buf.readUInt32LE(8);
    const m = buf.readUInt32LE(12);
    expect(d).toBe(DIM);
    // header, artwork ids, each artwork's card, card ids, scales, int8 embeddings
    expect(buf.length).toBe(16 + 16 * n + 4 * n + 16 * m + 4 * n + n * d);
  });

  it("loads, with tens of thousands of artworks that each belong to a card", () => {
    const index = readArtIndex(buf);
    expect(index.size).toBeGreaterThan(30_000);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    for (const r of [0, Math.floor(index.size / 2), index.size - 1]) {
      expect(index.ids[r]).toMatch(uuid);
      expect(index.oracleOf(r)).toMatch(uuid);
      expect(index.rowsOf(index.oracleOf(r))).toContain(r);
      // Stored embeddings are unit length (within int8 rounding).
      const v = index.vector(r);
      expect(Math.hypot(...v)).toBeCloseTo(1, 1);
    }
  });
});
