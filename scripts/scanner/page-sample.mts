/**
 * The binder pages page-eval.mts measures on: picks cards from your local card database with a
 * fixed seed (mostly 2015 and later, a quarter older, as in a Commander player's binders),
 * downloads their large scans from Scryfall once into data/page-eval/cards/, and composes the pages
 * (page-compose.mts) into data/page-eval/pages/ with what is on each (pages.json). Run again, it
 * reuses both, so every run measures the same pages.
 *
 * `--seed=<n>` makes a second, held-out set in data/page-eval/seed-<n>/ (the rules for what is
 * ticked were tuned on the first set), with some pages photographed with the phone turned a
 * quarter turn either way or upside down.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { createClient } from "@libsql/client";
import type { Quad } from "../../src/scanner/geometry";
import { composePage } from "./page-compose.mts";
import { loadRGBA, rng } from "./simulate.mts";

export const DIR = path.join(process.cwd(), "data", "page-eval");
const UA = "mtg-deck-builder/0.1 (personal collection app; page-eval)";

export interface PageTruth {
  file: string;
  cols: number;
  rows: number;
  width: number;
  height: number;
  /** Scryfall id in each slot (row by row), null for an empty pocket. */
  ids: (string | null)[];
  quads: (Quad | null)[];
  notes: string[];
}

export interface SampleCard {
  id: string;
  oracleId: string;
  name: string;
  set: string;
  cn: string;
  released: string;
}

/** Layouts: mostly 9-pocket pages, a few 4- and 12-pocket ones. */
function layouts(count: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < count; i++) out.push(i % 12 === 5 ? [2, 2] : i % 12 === 11 ? [4, 3] : [3, 3]);
  return out;
}

/** The default set (seed 2026) lives in data/page-eval; a held-out set in data/page-eval/seed-<n>. */
export const setDir = (seed: number) => (seed === 2026 ? DIR : path.join(DIR, `seed-${seed}`));

/** How the phone was turned to the page for page `i` of a held-out set: 0, 90 (clockwise), -90 or 180. */
function turnOf(i: number, seed: number): number {
  if (seed === 2026) return 0;
  return i % 6 === 1 ? -90 : i % 6 === 3 ? 90 : i % 12 === 7 ? 180 : 0;
}

export async function samplePages(count: number, seed = 2026): Promise<{ pages: PageTruth[]; cards: Map<string, SampleCard> }> {
  const dir = setDir(seed);
  const index = path.join(dir, "pages.json");
  const cardsFile = path.join(dir, "cards.json");
  if (fs.existsSync(index) && fs.existsSync(cardsFile)) {
    const pages: PageTruth[] = JSON.parse(fs.readFileSync(index, "utf8"));
    if (pages.length >= count) {
      const cards: SampleCard[] = JSON.parse(fs.readFileSync(cardsFile, "utf8"));
      return { pages: pages.slice(0, count), cards: new Map(cards.map((c) => [c.id, c])) };
    }
  }
  fs.mkdirSync(path.join(DIR, "cards"), { recursive: true });
  fs.mkdirSync(path.join(dir, "pages"), { recursive: true });
  const db = createClient({ url: "file:" + path.join(process.cwd(), "data", "mtg.db") });
  const rows = (
    await db.execute(
      `select id, oracle_id, name, set_code, collector_number, released_at, image_normal from printings
       where lang = 'en' and image_normal is not null and released_at is not null
         and set_type not in ('token', 'memorabilia', 'minigame', 'alchemy', 'vanguard', 'treasure_chest')
         and name not like '%//%' order by id`,
    )
  ).rows as unknown as { id: string; oracle_id: string; name: string; set_code: string; collector_number: string; released_at: string; image_normal: string }[];
  const modern = rows.filter((x) => x.released_at >= "2015-01-01");
  const older = rows.filter((x) => x.released_at < "2015-01-01");
  const r = rng(seed);
  const cards = new Map<string, SampleCard>();
  const pages: PageTruth[] = [];
  const pick = () => {
    const pool = r() < 0.75 ? modern : older;
    return pool[Math.floor(r() * pool.length)];
  };
  for (const [p, [cols, rows_]] of layouts(count).entries()) {
    const n = cols * rows_;
    const empties = new Set<number>();
    if (r() < 0.5) for (let k = 1 + Math.floor(r() * 3); k > 0; k--) empties.add(Math.floor(r() * n));
    const ids: (string | null)[] = [];
    const images = [];
    for (let k = 0; k < n; k++) {
      if (empties.has(k)) {
        ids.push(null);
        images.push(null);
        continue;
      }
      const c = pick();
      const file = path.join(DIR, "cards", `${c.id}.jpg`);
      if (!fs.existsSync(file)) {
        const url = c.image_normal.replace("/normal/", "/large/");
        const res = await fetch(url, { headers: { "User-Agent": UA } });
        if (!res.ok) throw new Error(`${url}: ${res.status}`);
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        await new Promise((ok) => setTimeout(ok, 80));
      }
      cards.set(c.id, { id: c.id, oracleId: c.oracle_id, name: c.name, set: c.set_code, cn: c.collector_number, released: c.released_at });
      ids.push(c.id);
      images.push(await loadRGBA(await sharp(file).resize(630, 880, { fit: "fill" }).toBuffer()));
    }
    const landscape = cols > rows_;
    const width = landscape ? 3000 : 2250;
    const height = landscape ? 2250 : 3000;
    const composed = await composePage(images, { cols, rows: rows_, width, height }, r);
    const file = path.join(dir, "pages", `${String(p + 1).padStart(2, "0")}.jpg`);
    const turn = turnOf(p, seed);
    // A turned phone: the photo turns, and so does where each card is in it.
    const at = (q: Quad | null): Quad | null =>
      q &&
      (q.map(({ x, y }) => (turn === 90 ? { x: height - y, y: x } : turn === -90 ? { x: y, y: width - x } : turn === 180 ? { x: width - x, y: height - y } : { x, y })) as Quad);
    fs.writeFileSync(file, turn ? await sharp(composed.jpeg).rotate(turn).jpeg({ quality: 92 }).toBuffer() : composed.jpeg);
    const notes = turn ? [...composed.notes, `phone turned ${turn === 180 ? "upside down" : turn > 0 ? "a quarter turn clockwise" : "a quarter turn anticlockwise"}`] : composed.notes;
    const [w2, h2] = turn === 90 || turn === -90 ? [height, width] : [width, height];
    pages.push({ file: path.relative(dir, file), cols, rows: rows_, width: w2, height: h2, ids, quads: composed.quads.map(at), notes });
    console.log(`page ${p + 1}: ${cols}x${rows_}, ${ids.filter(Boolean).length} cards, ${notes.join(", ")}`);
  }
  fs.writeFileSync(index, JSON.stringify(pages, null, 1));
  fs.writeFileSync(cardsFile, JSON.stringify([...cards.values()], null, 1));
  return { pages, cards };
}

if (process.argv[1]?.endsWith("page-sample.mts")) {
  const seed = Number(process.argv.find((a) => a.startsWith("--seed="))?.slice(7) ?? 2026);
  const { pages } = await samplePages(Number(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? 36), seed);
  console.log(`${pages.length} pages in ${setDir(seed)}`);
}
