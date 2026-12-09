/*
 * CLIP's byte-pair tokenizer (as in OpenAI CLIP and open_clip's SimpleTokenizer): lowercase, split
 * into words, then merge byte pairs by rank. The merges list ships as vibe-data/clip-bpe.txt.gz.
 */

export const SOT = 49406;
export const EOT = 49407;
export const CONTEXT = 77;

/** Byte -> character, and the characters in vocabulary order (printable bytes first, as CLIP has them). */
function bytesToUnicode(): { byByte: string[]; ordered: string[] } {
  const bs: number[] = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++)
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  const byByte: string[] = new Array(256);
  bs.forEach((b, i) => (byByte[b] = String.fromCharCode(cs[i])));
  return { byByte, ordered: cs.map((c) => String.fromCharCode(c)) };
}

const PATTERN = /<start_of_text>|<end_of_text>|'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/giu;

export class ClipTokenizer {
  private byteEncoder: string[];
  private encoder = new Map<string, number>();
  private ranks = new Map<string, number>();
  private cache = new Map<string, string[]>();

  /** `merges`: the text of clip-bpe.txt.gz, unzipped. */
  constructor(merges: string) {
    const { byByte, ordered } = bytesToUnicode();
    this.byteEncoder = byByte;
    const lines = merges.split("\n").slice(1, 49152 - 256 - 2 + 1);
    const vocab = [...ordered];
    vocab.push(...ordered.map((v) => `${v}</w>`));
    lines.forEach((line, i) => {
      const [a, b] = line.split(" ");
      this.ranks.set(`${a} ${b}`, i);
      vocab.push(a + b);
    });
    vocab.push("<start_of_text>", "<end_of_text>");
    vocab.forEach((v, i) => this.encoder.set(v, i));
  }

  private bpe(token: string): string[] {
    const had = this.cache.get(token);
    if (had) return had;
    const chars = [...token];
    let word = [...chars.slice(0, -1), `${chars[chars.length - 1]}</w>`];
    while (word.length > 1) {
      let best = -1;
      let bestRank = Infinity;
      for (let i = 0; i < word.length - 1; i++) {
        const r = this.ranks.get(`${word[i]} ${word[i + 1]}`);
        if (r !== undefined && r < bestRank) {
          bestRank = r;
          best = i;
        }
      }
      if (best < 0) break;
      const first = word[best];
      const second = word[best + 1];
      const next: string[] = [];
      for (let i = 0; i < word.length; ) {
        if (i < word.length - 1 && word[i] === first && word[i + 1] === second) {
          next.push(first + second);
          i += 2;
        } else {
          next.push(word[i]);
          i += 1;
        }
      }
      word = next;
    }
    this.cache.set(token, word);
    return word;
  }

  /** Token IDs of the text alone (no start or end tokens). */
  encode(text: string): number[] {
    const clean = text.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    const ids: number[] = [];
    for (const m of clean.matchAll(PATTERN)) {
      const bytes = new TextEncoder().encode(m[0]);
      const token = Array.from(bytes, (b) => this.byteEncoder[b]).join("");
      for (const piece of this.bpe(token)) {
        const id = this.encoder.get(piece);
        if (id !== undefined) ids.push(id);
      }
    }
    return ids;
  }

  /** Start token, the text's tokens and the end token, cut to CLIP's 77. */
  tokenize(text: string): number[] {
    const ids = [SOT, ...this.encode(text)].slice(0, CONTEXT - 1);
    ids.push(EOT);
    return ids;
  }
}
