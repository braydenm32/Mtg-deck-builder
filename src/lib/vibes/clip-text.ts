import zlib from "node:zlib";
import { dataFile } from "@/lib/data-files";
import { ClipTokenizer } from "./clip-tokenizer";
import { readTensorPack, type Tensor } from "./tensor-pack";

/*
 * CLIP's text encoder (ViT-B/32, LAION-2B) in plain TypeScript: turns a phrase ("sexy", "cozy
 * tavern") into the 512 numbers that card artworks are compared with (art-index.ts). Weights are
 * int8 (vibe-data/clip-text-*.bin, exported by scripts/vibes/export-text-model.py); one phrase
 * takes a few hundred milliseconds, and the result is stored with the vibe, so this runs only
 * when a vibe is made or changed.
 */

const WIDTH = 512;
const HEADS = 8;
const LAYERS = 12;
const HEAD = WIDTH / HEADS;

type Weights = { get: (name: string) => Tensor };

type Model = { tokenizer: ClipTokenizer; w: Weights };
let loading: Promise<Model> | undefined;

/** The tokenizer and weights, read once (on Vercel fetched once per instance, src/lib/data-files.ts). */
function load(): Promise<Model> {
  loading ??= (async () => {
    const [bpe, ...packs] = await Promise.all(["clip-bpe.txt.gz", "clip-text-emb.bin", "clip-text-net.bin"].map((f) => dataFile(`vibe-data/${f}`)));
    const tokenizer = new ClipTokenizer(zlib.gunzipSync(bpe).toString("utf8"));
    const tensors = new Map<string, Tensor>();
    for (const p of packs) for (const [k, v] of readTensorPack(p).tensors) tensors.set(k, v);
    const get = (name: string) => {
      const t = tensors.get(name);
      if (!t) throw new Error(`CLIP weights miss ${name}`);
      return t;
    };
    return { tokenizer, w: { get } };
  })();
  loading.catch(() => (loading = undefined));
  return loading;
}

const f32 = (t: Tensor) => {
  if (t.dtype !== "f32") throw new Error("expected float32");
  return t.data;
};

/** y[r] = sum_j W[r][j] x[j] + b[r], for each of n rows of x (n x in) -> (n x out). */
function linear(x: Float32Array, n: number, w: Tensor, b?: Float32Array): Float32Array {
  const [outDim, inDim] = w.shape;
  const y = new Float32Array(n * outDim);
  if (w.dtype === "i8") {
    const q = w.data;
    const s = w.scales;
    for (let r = 0; r < outDim; r++) {
      const row = r * inDim;
      for (let t = 0; t < n; t++) {
        const xi = t * inDim;
        let acc = 0;
        for (let j = 0; j < inDim; j++) acc += q[row + j] * x[xi + j];
        y[t * outDim + r] = acc * s[r] + (b ? b[r] : 0);
      }
    }
  } else {
    const d = w.data;
    for (let r = 0; r < outDim; r++)
      for (let t = 0; t < n; t++) {
        let acc = 0;
        for (let j = 0; j < inDim; j++) acc += d[r * inDim + j] * x[t * inDim + j];
        y[t * outDim + r] = acc + (b ? b[r] : 0);
      }
  }
  return y;
}

function layerNorm(x: Float32Array, n: number, g: Float32Array, b: Float32Array): Float32Array {
  const y = new Float32Array(x.length);
  for (let t = 0; t < n; t++) {
    const o = t * WIDTH;
    let mean = 0;
    for (let j = 0; j < WIDTH; j++) mean += x[o + j];
    mean /= WIDTH;
    let v = 0;
    for (let j = 0; j < WIDTH; j++) v += (x[o + j] - mean) ** 2;
    const inv = 1 / Math.sqrt(v / WIDTH + 1e-5);
    for (let j = 0; j < WIDTH; j++) y[o + j] = (x[o + j] - mean) * inv * g[j] + b[j];
  }
  return y;
}

// GELU with erf (Abramowitz-Stegun 7.1.26, error < 1.5e-7).
function erf(x: number): number {
  const s = Math.sign(x);
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}
const gelu = (x: number) => 0.5 * x * (1 + erf(x / Math.SQRT2));

/** The text's CLIP embedding, length 1 (512 numbers). */
export async function embedText(text: string): Promise<Float32Array> {
  const { tokenizer, w } = await load();
  const ids = tokenizer.tokenize(text);
  const n = ids.length;
  const tok = w.get("token_embedding");
  const pos = f32(w.get("positional_embedding"));
  let x = new Float32Array(n * WIDTH);
  for (let t = 0; t < n; t++) {
    const row = ids[t] * WIDTH;
    const s = tok.dtype === "i8" ? tok.scales[ids[t]] : 1;
    for (let j = 0; j < WIDTH; j++) x[t * WIDTH + j] = tok.data[row + j] * s + pos[t * WIDTH + j];
  }
  const scale = 1 / Math.sqrt(HEAD);
  for (let l = 0; l < LAYERS; l++) {
    const p = (k: string) => w.get(`${l}.${k}`);
    // Attention, each token looking only at itself and the tokens before it.
    const h = layerNorm(x, n, f32(p("ln_1.weight")), f32(p("ln_1.bias")));
    const qkv = linear(h, n, p("attn.in_proj_weight"), f32(p("attn.in_proj_bias")));
    const att = new Float32Array(n * WIDTH);
    const scores = new Float32Array(n);
    for (let head = 0; head < HEADS; head++) {
      const ho = head * HEAD;
      for (let i = 0; i < n; i++) {
        let max = -Infinity;
        for (let j = 0; j <= i; j++) {
          let d = 0;
          for (let k = 0; k < HEAD; k++) d += qkv[i * 3 * WIDTH + ho + k] * qkv[j * 3 * WIDTH + WIDTH + ho + k];
          scores[j] = d * scale;
          if (scores[j] > max) max = scores[j];
        }
        let sum = 0;
        for (let j = 0; j <= i; j++) sum += scores[j] = Math.exp(scores[j] - max);
        for (let j = 0; j <= i; j++) {
          const a = scores[j] / sum;
          for (let k = 0; k < HEAD; k++) att[i * WIDTH + ho + k] += a * qkv[j * 3 * WIDTH + 2 * WIDTH + ho + k];
        }
      }
    }
    const o = linear(att, n, p("attn.out_proj.weight"), f32(p("attn.out_proj.bias")));
    for (let i = 0; i < x.length; i++) x[i] += o[i];
    // MLP.
    const h2 = layerNorm(x, n, f32(p("ln_2.weight")), f32(p("ln_2.bias")));
    const fc = linear(h2, n, p("mlp.c_fc.weight"), f32(p("mlp.c_fc.bias")));
    for (let i = 0; i < fc.length; i++) fc[i] = gelu(fc[i]);
    const m = linear(fc, n, p("mlp.c_proj.weight"), f32(p("mlp.c_proj.bias")));
    const next = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) next[i] = x[i] + m[i];
    x = next;
  }
  // The end token's output, normalised, projected, normalised to length 1.
  const last = x.subarray((n - 1) * WIDTH, n * WIDTH);
  const ln = layerNorm(last, 1, f32(w.get("ln_final.weight")), f32(w.get("ln_final.bias")));
  const e = linear(ln, 1, w.get("text_projection"));
  let norm = 0;
  for (const v of e) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < e.length; i++) e[i] /= norm;
  return e;
}

/** Token IDs, for tests against the Python tokenizer. */
export const tokenizeForTest = async (text: string) => (await load()).tokenizer.tokenize(text);
