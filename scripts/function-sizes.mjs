/**
 * What each server function carries, from the build's traces (.next/server/**\/*.nft.json): run
 * after a build (`LEAN_FUNCTIONS=1 npm run build` to see what Vercel gets). Every deployment keeps a
 * copy of every function, and Vercel's free plan has 10 GB for all of them (docs/hosting.md), so
 * pages should stay at a few MB. Prints the biggest functions and the biggest files among them.
 *
 * With limits it fails (exit 1) when a function is over them; CI runs it on a lean build:
 *   LEAN_FUNCTIONS=1 npm run build && node scripts/function-sizes.mjs --max-page-mb 8 --max-scan-mb 60
 * --max-scan-mb is for the scanner's API routes (app/api/scan/**, which carry the OCR engine),
 * --max-page-mb for every other page and route. In December 2026 they were about 3.4 MB per page
 * (4.3 MB for the scan page) and 46 MB for the scanner.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const server = path.join(root, ".next", "server");
if (!fs.existsSync(server)) {
  console.error("No build: run `npm run build` first.");
  process.exit(1);
}
const limit = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const n = Number(process.argv[i + 1]);
  if (!(n > 0)) {
    console.error(`--${name} needs a number of MB`);
    process.exit(2);
  }
  return n * 1e6;
};
const maxPage = limit("max-page-mb");
const maxScan = limit("max-scan-mb");
const checking = maxPage !== undefined || maxScan !== undefined;
// Only a lean build is what Vercel ships (scripts/server-data.mjs writes server-data.json for one).
if (checking && !fs.existsSync(path.join(root, "server-data.json"))) {
  console.error("Size limits apply to what Vercel ships: build with `LEAN_FUNCTIONS=1 npm run build` first.");
  process.exit(2);
}
// In a git worktree whose node_modules is a link to another checkout, the build can't trace into
// node_modules, so every size here comes out too small.
if (fs.lstatSync(path.join(root, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink()) {
  console.warn("Note: node_modules is a link to another folder, so the build didn't trace it and these sizes are too small.");
}
const traces = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".nft.json")) traces.push(p);
  }
})(server);

const sizes = new Map();
const size = (f) => {
  if (!sizes.has(f)) sizes.set(f, fs.existsSync(f) ? fs.statSync(f).size : 0);
  return sizes.get(f);
};
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
const all = new Set();
const rows = traces.map((t) => {
  const files = JSON.parse(fs.readFileSync(t, "utf8")).files.map((f) => path.resolve(path.dirname(t), f));
  for (const f of files) all.add(f);
  return { route: path.relative(server, t).replace(/\.nft\.json$/, ""), bytes: files.reduce((s, f) => s + size(f), size(t.replace(/\.nft\.json$/, ""))) };
});
rows.sort((a, b) => b.bytes - a.bytes);
console.log("Biggest functions:");
for (const r of rows.slice(0, 12)) console.log(`  ${mb(r.bytes).padStart(9)}  ${r.route}`);
console.log(`${rows.length} functions, ${mb(rows.reduce((s, r) => s + r.bytes, 0))} if each were kept apart, ${mb([...all].reduce((s, f) => s + size(f), 0))} of distinct files`);
console.log("Biggest files:");
for (const f of [...all].sort((a, b) => size(b) - size(a)).slice(0, 10)) console.log(`  ${mb(size(f)).padStart(9)}  ${path.relative(root, f)}`);

if (checking) {
  const isScan = (route) => route.startsWith("app/api/scan/") || route === "app/api/scan/route.js";
  const over = rows.filter((r) => {
    const max = isScan(r.route) ? maxScan : maxPage;
    return max !== undefined && r.bytes > max;
  });
  if (over.length) {
    console.error(`\n${over.length} function(s) over the limit:`);
    for (const r of over) console.error(`  ${mb(r.bytes).padStart(9)}  ${r.route} (limit ${mb(isScan(r.route) ? maxScan : maxPage)})`);
    console.error("Something big is being packed into the server functions. See \"Function storage\" in docs/hosting.md: big files the server reads go through src/lib/data-files.ts, not into the functions.");
    process.exit(1);
  }
  console.log(`\nAll functions within the limits (pages ${maxPage ? mb(maxPage) : "unchecked"}, scanner ${maxScan ? mb(maxScan) : "unchecked"}).`);
}
