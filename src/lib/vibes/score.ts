import type { ArtIndex } from "./art-index";

/*
 * How well each artwork fits a vibe, 0..1. The phrase's CLIP embedding is compared with every
 * artwork's; thumbs up and down pull the vibe towards the artworks you liked and away from the
 * ones you didn't (Rocchio feedback). Each signal is turned into a z-score over all artworks, so
 * they mix on one scale, and the fit comes from the rank:
 *
 *   top 2% of all artworks: 1 (clearly the vibe)
 *   top 6%: 0.5 (counts as in the look, FITS)
 *   top 15%: 0 (anything lower doesn't fit)
 *
 * An artwork you liked always fits (1) and one you turned down never does (0).
 */

export type VibeQuery = { embedding: Float32Array; likes: readonly string[]; dislikes: readonly string[] };
export type VibeScores = {
  /** Fit per artwork row, 0..1. */
  fit: Float32Array;
  /** The mixed score per row (higher = more the vibe), for ranking. */
  score: Float32Array;
};

export const TOP_FULL = 0.02;
export const TOP_FITS = 0.06;
export const TOP_ANY = 0.15;

function zScore(s: Float32Array): Float32Array {
  let mean = 0;
  for (const v of s) mean += v;
  mean /= s.length || 1;
  let sq = 0;
  for (const v of s) sq += (v - mean) ** 2;
  const sd = Math.sqrt(sq / (s.length || 1)) || 1;
  const out = new Float32Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = (s[i] - mean) / sd;
  return out;
}

function centroid(index: ArtIndex, rows: number[]): Float32Array {
  const c = new Float32Array(index.vector(0).length);
  for (const r of rows) {
    const v = index.vector(r);
    for (let j = 0; j < c.length; j++) c[j] += v[j];
  }
  let norm = 0;
  for (const v of c) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let j = 0; j < c.length; j++) c[j] /= norm;
  return c;
}

/** How much the thumbs count against the phrase, growing with how many you gave. */
export const likeWeight = (n: number) => Math.min(1, 0.3 * n);
export const dislikeWeight = (n: number) => Math.min(0.6, 0.2 * n);

export function vibeScores(index: ArtIndex, q: VibeQuery): VibeScores {
  const likes = q.likes.map((id) => index.row.get(id)).filter((r): r is number => r !== undefined);
  const dislikes = q.dislikes.map((id) => index.row.get(id)).filter((r): r is number => r !== undefined);
  const score = zScore(index.scores(q.embedding));
  if (likes.length) {
    const z = zScore(index.scores(centroid(index, likes)));
    const w = likeWeight(likes.length);
    for (let i = 0; i < score.length; i++) score[i] += w * z[i];
  }
  if (dislikes.length) {
    const z = zScore(index.scores(centroid(index, dislikes)));
    const w = dislikeWeight(dislikes.length);
    for (let i = 0; i < score.length; i++) score[i] -= w * z[i];
  }
  const sorted = Float32Array.from(score).sort().reverse();
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const [full, fits, any] = [at(TOP_FULL), at(TOP_FITS), at(TOP_ANY)];
  const fit = new Float32Array(score.length);
  for (let i = 0; i < score.length; i++) {
    const s = score[i];
    fit[i] = s >= full ? 1 : s >= fits ? 0.5 + (0.5 * (s - fits)) / (full - fits || 1) : s >= any ? (0.5 * (s - any)) / (fits - any || 1) : 0;
  }
  for (const r of likes) fit[r] = 1;
  for (const r of dislikes) fit[r] = 0;
  return { fit, score };
}
