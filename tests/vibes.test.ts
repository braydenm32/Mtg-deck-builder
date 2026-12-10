import { describe, expect, it } from "vitest";
import { embedText, tokenizeForTest } from "@/lib/vibes/clip-text";
import { readArtIndex } from "@/lib/vibes/art-index";
import { vibeScores } from "@/lib/vibes/score";
import { decodeEmbedding, encodeEmbedding } from "@/lib/vibes/store";
import { expandPhrase } from "@/lib/vibes/edit";
import { makeArtIndex, vec } from "./vibe-helpers";

const id = (i: number) => `44444444-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const cos = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i], 0);

describe("CLIP text encoder", () => {
  it("tokenizes like CLIP", async () => {
    const cases: [string, number[]][] = [
      ["sexy", [49406, 38127, 49407]],
      ["a seductive alluring woman", [49406, 320, 43721, 813, 1351, 2308, 49407]],
      ["Vampires & blood!", [49406, 30868, 261, 3590, 256, 49407]],
      ["a beach at sunset, 1990s", [49406, 320, 2117, 536, 3424, 267, 272, 280, 280, 271, 338, 49407]],
      ["Ætherflux 2025 — glowing", [49406, 42495, 1160, 25249, 273, 271, 273, 276, 2005, 18437, 49407]],
      ["don't they're", [49406, 847, 713, 889, 982, 49407]],
    ];
    for (const [text, ids] of cases) expect(await tokenizeForTest(text)).toEqual(ids);
  });

  it("puts similar phrases close together", async () => {
    const creepy = await embedText("creepy horror");
    expect(cos(creepy, creepy)).toBeCloseTo(1, 4);
    expect(cos(creepy, await embedText("a scary horror painting"))).toBeGreaterThan(cos(creepy, await embedText("a cute fluffy puppy")) + 0.1);
  }, 20_000);

  it("stores embeddings as base64 and reads slang as plain words", () => {
    const e = Float32Array.from({ length: 512 }, (_, i) => Math.sin(i));
    expect([...decodeEmbedding(encodeEmbedding(e))]).toEqual([...e]);
    expect(expandPhrase("thirst trap vampires")).toBe("sexy, seductive and attractive vampires");
    expect(expandPhrase("Thirsty")).toBe("sexy, seductive and attractive");
    expect(expandPhrase("cozy")).toBe("cozy");
  });
});

describe("vibe scores", () => {
  // 100 artworks: 0..4 point along axis 0 (the vibe), 50 partly; the rest elsewhere, less and less like it.
  const rows: [string, string, number[]][] = Array.from({ length: 100 }, (_, i) => [id(i), id(1000 + (i % 50)), i < 5 ? vec(0, 1, i * 0.1) : vec(2 + i, 0, i === 50 ? 0.4 : -0.01 * i)]);
  const index = readArtIndex(makeArtIndex(rows));

  it("reads the index", () => {
    expect(index.size).toBe(100);
    expect(index.ids[0]).toBe(id(0));
    expect(index.oracleOf(index.row.get(id(3))!)).toBe(id(1003));
    expect(index.rowsOf(id(1003)).map((r) => index.ids[r]).sort()).toEqual([id(3), id(53)]);
    expect(cos(index.vector(0), Float32Array.from(vec(0)))).toBeGreaterThan(0.99);
  });

  it("fits the top few percent, and thumbs move artworks in and out", () => {
    const q = Float32Array.from(vec(0));
    const s = vibeScores(index, { embedding: q, likes: [], dislikes: [] });
    const fit = (i: number) => s.fit[index.row.get(id(i))!];
    // Top 2% fit fully, the top 6% count as in the vibe, the 15% edge and below don't.
    expect(fit(0)).toBe(1);
    expect(fit(4)).toBeGreaterThanOrEqual(0.5);
    expect(fit(20)).toBe(0);
    const tuned = vibeScores(index, { embedding: q, likes: [id(20)], dislikes: [id(0)] });
    expect(tuned.fit[index.row.get(id(20))!]).toBe(1);
    expect(tuned.fit[index.row.get(id(0))!]).toBe(0);
    // A liked artwork's own score rises too (the vibe moves towards it), not only its fit.
    expect(tuned.score[index.row.get(id(20))!]).toBeGreaterThan(s.score[index.row.get(id(20))!]);
  });
});
