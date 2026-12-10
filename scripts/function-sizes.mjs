/**
 * What each server function carries, from the build's traces (.next/server/**\/*.nft.json): run
 * after a build (`LEAN_FUNCTIONS=1 npm run build` to see what Vercel gets). Every deployment keeps a
 * copy of every function, and Vercel's free plan has 10 GB for all of them (docs/hosting.md), so
 * pages should stay at a few MB. Prints the biggest functions and the biggest files among them.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const server = path.join(root, ".next", "server");
if (!fs.existsSync(server)) {
  console.error("No build: run `npm run build` first.");
  process.exit(1);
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
