/**
 * For tuning the page finder: draws the grid it finds (yellow), each card it fits (red; magenta
 * when its edges weren't found), the card-shaped blobs it started from (cyan) and where the cards
 * really are (green) on composed pages, into
 * data/page-eval/drawn/.
 *
 *   npx tsx scripts/scanner/page-draw.mts 3 17 ...   (page numbers)
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { Quad } from "../../src/scanner/geometry";
import { findPageGrid, PAGE_LAYOUTS, pageBlobs } from "../../src/scanner/page";
import { decodeImage } from "../../src/scanner/server";
import { DIR, type PageTruth } from "./page-sample.mts";

const pages: PageTruth[] = JSON.parse(fs.readFileSync(path.join(DIR, "pages.json"), "utf8"));
fs.mkdirSync(path.join(DIR, "drawn"), { recursive: true });
for (const n of process.argv.slice(2).map(Number)) {
  const p = pages[n - 1];
  const buf = fs.readFileSync(path.join(DIR, p.file));
  const frame = await decodeImage(buf);
  const layout = Object.values(PAGE_LAYOUTS).find((l) => l.cols === p.cols && l.rows === p.rows)!;
  const g = findPageGrid(frame, layout);
  const poly = (q: Quad, c: string) => `<polygon points="${q.map((v) => `${v.x},${v.y}`).join(" ")}" fill="none" stroke="${c}" stroke-width="6"/>`;
  const svg = `<svg width="${frame.width}" height="${frame.height}" xmlns="http://www.w3.org/2000/svg">${p.quads.flatMap((q) => (q ? [poly(q, "lime")] : [])).join("")}${(g?.cells ?? []).map((c) => poly(c.quad, c.fitted ? "red" : "magenta")).join("")}${g ? poly(g.outline, "yellow") : ""}${pageBlobs(frame).map((q) => poly(q, "cyan")).join("")}</svg>`;
  const out = path.join(DIR, "drawn", `${String(n).padStart(2, "0")}.jpg`);
  await sharp(await sharp(buf).composite([{ input: Buffer.from(svg) }]).toBuffer()).resize(800).toFile(out);
  console.log(`page ${n}: ${g ? `${g.seen} cards seen` : "no grid"} -> ${out}`);
}
