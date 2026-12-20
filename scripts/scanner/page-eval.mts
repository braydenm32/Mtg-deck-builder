/**
 * Measures binder-page scanning on composed pages (see page-sample.mts and page-compose.mts).
 *
 *   npx tsx scripts/scanner/page-eval.mts [count=36] [--find] [--verbose] [--page=n,m] [--dump=file.jsonl] [--seed=n]
 *
 * For each page: finds the grid, flattens each pocket and reads it exactly as POST /api/scan/page
 * does (scanPage), against your local card database (`npm run sync:cards` first). Reports cards
 * found, right card, right printing, what would be ticked, wrong cards among the ticked (must be
 * zero), empty pockets called empty, and the server's time per page. `--find` only fits the grids
 * and reports how far each card's corners are from where they really are.
 *
 * These are composed pages, not photos of a real binder: see docs/scanner.md, "Binder pages".
 */
import fs from "node:fs";
import path from "node:path";
import { openDb } from "../../src/db/client";
import { findPageGrid, PAGE_LAYOUTS, type PageLayout } from "../../src/scanner/page";
import { scanPage } from "../../src/scanner/page-scan";
import { decodeImage, getRecognizerDeps } from "../../src/scanner/server";
import { samplePages, setDir } from "./page-sample.mts";

const flags = process.argv.slice(2).filter((a) => a.startsWith("--"));
const [countArg] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const findOnly = flags.includes("--find");
const verbose = flags.includes("--verbose");
const only = flags.find((f) => f.startsWith("--page="))?.slice(7);
/** --dump=file.jsonl: one line per pocket with what the reader saw, for tuning the page's own rules. */
const dump = flags.find((f) => f.startsWith("--dump="))?.slice(7);
if (dump) fs.writeFileSync(dump, "");
/** --seed=<n>: the held-out set (see page-sample.mts). */
const seed = Number(flags.find((f) => f.startsWith("--seed="))?.slice(7) ?? 2026);
const DIR = setDir(seed);
const { pages, cards } = await samplePages(Number(countArg ?? 36), seed);

const layoutOf = (cols: number, rows: number): PageLayout => Object.values(PAGE_LAYOUTS).find((l) => l.cols === cols && l.rows === rows)!;
const deps = findOnly ? null : await getRecognizerDeps(await openDb());

const s = { pages: 0, gridFound: 0, slots: 0, cards: 0, empty: 0, located: 0, rightCard: 0, rightPrinting: 0, sure: 0, sureWrongCard: 0, sureWrongPrinting: 0, guessed: 0, guessedWrongCard: 0, guessedWrongPrinting: 0, ask: 0, askRight: 0, emptyCalled: 0, emptyAsWrong: 0, cardCalledEmpty: 0 };
const times: number[] = [];
const errs: number[] = [];
const centreErrs: number[] = [];
const lines: string[] = [];
for (const [n, p] of pages.entries()) {
  if (only && !only.split(",").includes(String(n + 1))) continue;
  const frame = await decodeImage(fs.readFileSync(path.join(DIR, p.file)));
  const layout = layoutOf(p.cols, p.rows);
  s.pages++;
  const t0 = Date.now();
  if (findOnly) {
    const grid = findPageGrid(frame, layout);
    const ms = Date.now() - t0;
    times.push(ms);
    if (!grid) {
      lines.push(`page ${n + 1}: no grid (${ms} ms)`);
      continue;
    }
    s.gridFound++;
    const pageErr: number[] = [];
    for (const c of grid.cells) {
      const truth = p.quads[c.row * p.cols + c.col];
      if (!truth) continue;
      const width = Math.hypot(truth[1].x - truth[0].x, truth[1].y - truth[0].y);
      const e = Math.max(...truth.map((t, i) => Math.hypot(t.x - c.quad[i].x, t.y - c.quad[i].y))) / width;
      pageErr.push(e);
      errs.push(e);
      const tc = { x: (truth[0].x + truth[1].x + truth[2].x + truth[3].x) / 4, y: (truth[0].y + truth[1].y + truth[2].y + truth[3].y) / 4 };
      const fc = { x: (c.quad[0].x + c.quad[1].x + c.quad[2].x + c.quad[3].x) / 4, y: (c.quad[0].y + c.quad[1].y + c.quad[2].y + c.quad[3].y) / 4 };
      centreErrs.push(Math.hypot(fc.x - tc.x, fc.y - tc.y) / width);
    }
    const worst = Math.max(...pageErr);
    lines.push(`page ${n + 1}: ${grid.seen} seen${grid.sideways ? " sideways" : ""}, worst corner ${(worst * 100).toFixed(1)}% of a card's width, ${grid.cells.filter((c) => c.fitted).length}/${grid.cells.length} fitted, ${ms} ms${worst > 0.05 ? "   <-- " + p.notes.join(", ") : ""}`);
    continue;
  }
  const res = await scanPage(frame, deps!, layout);
  const ms = Date.now() - t0;
  times.push(ms);
  if (!res.grid) {
    lines.push(`page ${n + 1}: no grid found (${ms} ms) ${p.notes.join(", ")}`);
    s.slots += p.ids.length;
    s.cards += p.ids.filter(Boolean).length;
    s.empty += p.ids.filter((x) => !x).length;
    continue;
  }
  s.gridFound++;
  const out: string[] = [];
  for (const cell of res.cells) {
    const truthId = p.ids[cell.row * p.cols + cell.col];
    s.slots++;
    const got = cell.scan?.best?.printing;
    const label = got ? `${got.name} [${got.set} ${got.collectorNumber}]` : "nothing";
    if (!truthId) {
      s.empty++;
      if (cell.state === "empty") s.emptyCalled++;
      else if (cell.state === "sure" || cell.state === "guessed") s.emptyAsWrong++;
      if (cell.state !== "empty") out.push(`    (${cell.row + 1},${cell.col + 1}) empty pocket -> ${cell.state}: ${label}`);
      continue;
    }
    s.cards++;
    const truth = cards.get(truthId)!;
    if (cell.state === "empty") {
      s.cardCalledEmpty++;
      out.push(`    (${cell.row + 1},${cell.col + 1}) ${truth.name} [${truth.set} ${truth.cn}] -> called empty`);
      continue;
    }
    s.located++;
    const cardOk = got?.oracleId === truth.oracleId;
    const printOk = got?.scryfallId === truth.id;
    if (dump && cell.scan) {
      const sc = cell.scan;
      const second = sc.candidates.find((c) => c.printing.scryfallId !== got?.scryfallId);
      fs.appendFileSync(
        dump,
        JSON.stringify({
          page: n + 1, row: cell.row, col: cell.col, truth: `${truth.set} ${truth.cn}`, got: got ? `${got.set} ${got.collectorNumber}` : null,
          cardOk, printOk, state: cell.state, why: cell.why, status: sc.status, detail: +cell.detail.toFixed(1),
          collector: sc.best?.collectorScore, score: sc.best?.score, artSim: sc.best?.artSimilarity, second: second ? { p: `${second.printing.set} ${second.printing.collectorNumber}`, score: second.score, collector: second.collectorScore, artSim: second.artSimilarity } : null,
          read: sc.read.collectorText, parsed: sc.read.collector, nameScore: sc.name?.score, art: sc.art,
        }) + "\n",
      );
    }
    s.rightCard += +cardOk;
    s.rightPrinting += +printOk;
    if (cell.state === "sure") {
      s.sure++;
      if (!cardOk) s.sureWrongCard++;
      else if (!printOk) s.sureWrongPrinting++;
    } else if (cell.state === "guessed") {
      s.guessed++;
      if (!cardOk) s.guessedWrongCard++;
      else if (!printOk) s.guessedWrongPrinting++;
    } else {
      s.ask++;
      if (cardOk) s.askRight++;
    }
    if (!printOk || cell.state !== "sure" || verbose) {
      out.push(`    (${cell.row + 1},${cell.col + 1}) ${truth.name} [${truth.set} ${truth.cn}] -> ${cell.state}${cell.why ? ` (${cell.why})` : ""}: ${label}${!cardOk ? "  WRONG CARD" : !printOk ? "  other printing" : ""}`);
      if (verbose) out.push(`        name ${JSON.stringify(cell.scan?.read.nameText ?? "")} col ${JSON.stringify(cell.scan?.read.collectorText ?? "")} art ${cell.scan?.art ? `${cell.scan.art.name} ${cell.scan.art.similarity} +${cell.scan.art.margin}` : "-"}`);
    }
  }
  const sure = res.cells.filter((c) => c.state === "sure").length;
  lines.push(`page ${n + 1}: ${p.cols}x${p.rows}, ${sure} sure of ${p.ids.filter(Boolean).length} cards, ${ms} ms  (${p.notes.join(", ")})`);
  lines.push(...out);
  console.log(lines.slice(-1 - out.length).join("\n"));
}
if (findOnly) console.log(lines.join("\n"));
times.sort((a, b) => a - b);
errs.sort((a, b) => a - b);
const pct = (k: number, of: number) => `${k}/${of} (${of ? ((100 * k) / of).toFixed(1) : "0"}%)`;
console.log(`\n${s.pages} composed pages, grid found on ${s.gridFound}; server time per page: median ${(times[Math.floor(times.length / 2)] / 1000).toFixed(1)} s, slowest ${(times[times.length - 1] / 1000).toFixed(1)} s`);
if (findOnly) {
  const q = (f: number) => `${(errs[Math.floor(errs.length * f)] * 100).toFixed(1)}%`;
  centreErrs.sort((a, b) => a - b);
  const qc = (f: number) => `${(centreErrs[Math.floor(centreErrs.length * f)] * 100).toFixed(1)}%`;
  console.log(`card centre error (% of card width): median ${qc(0.5)}, 90th ${qc(0.9)}, worst ${qc(0.999)}`);
  console.log(`corner error (worst corner per card, % of card width): median ${q(0.5)}, 90th ${q(0.9)}, worst ${q(0.999)}; over 5%: ${errs.filter((e) => e > 0.05).length} of ${errs.length}`);
  process.exit(0);
}
console.log(`cards on the pages:        ${s.cards} (and ${s.empty} empty pockets)`);
console.log(`found (not called empty):  ${pct(s.located, s.cards)}`);
console.log(`right card:                ${pct(s.rightCard, s.cards)}`);
console.log(`right printing:            ${pct(s.rightPrinting, s.cards)}`);
console.log(`ticked, sure:              ${pct(s.sure, s.cards)}; wrong card ${s.sureWrongCard}, wrong printing ${s.sureWrongPrinting}`);
console.log(`ticked, printing guessed:  ${pct(s.guessed, s.cards)}; wrong card ${s.guessedWrongCard}, other printing ${s.guessedWrongPrinting}`);
console.log(`asking:                    ${pct(s.ask, s.cards)}; best guess right ${s.askRight}`);
console.log(`empty pockets called empty: ${pct(s.emptyCalled, s.empty)}; ticked as a card ${s.emptyAsWrong}; cards called empty ${s.cardCalledEmpty}`);
process.exit(0);
