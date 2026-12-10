/**
 * On Vercel (or with LEAN_FUNCTIONS=1): the big files the server reads (the vibes artwork index,
 * CLIP's text model, the scanner's art network and picture index) are left out of the functions
 * (next.config.ts), because every deployment keeps a copy of every function and with these inside
 * them the free plan's 10 GB of function storage filled in a day. Instead this lists their hashes
 * in server-data.json (next.config.ts hands it to the server as SERVER_DATA_FILES) and, except on
 * preview deployments, puts them in public/server-data/<content hash>/ as static files. The server
 * fetches each once per instance (src/lib/data-files.ts): previews from production (same hash) or
 * from the exact commit on GitHub.
 * Runs before `npm run build`; elsewhere it clears both and the server reads the files from disk.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SERVER_DATA = [
  "vibe-data/art-vibes.bin",
  "vibe-data/clip-bpe.txt.gz",
  "vibe-data/clip-text-emb.bin",
  "vibe-data/clip-text-net.bin",
  "scanner-data/art-net.bin",
  "scanner-data/art-index.bin",
];

const root = process.cwd();
const out = path.join(root, "public", "server-data");
const list = path.join(root, "server-data.json");
fs.rmSync(out, { recursive: true, force: true });
fs.rmSync(list, { force: true });

if (process.env.VERCEL !== "1" && process.env.LEAN_FUNCTIONS !== "1") {
  console.log("server-data: not needed (data files are read from disk)");
  process.exit(0);
}

const copy = process.env.VERCEL_ENV !== "preview";
const manifest = {};
for (const rel of SERVER_DATA) {
  const from = path.join(root, rel);
  if (!fs.existsSync(from)) {
    console.warn(`server-data: ${rel} missing, skipped`);
    continue;
  }
  const bytes = fs.readFileSync(from);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  if (copy) {
    const dir = path.join(out, sha.slice(0, 16));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, path.basename(rel)), bytes);
  }
  manifest[rel] = sha;
}
fs.writeFileSync(list, JSON.stringify(manifest));
console.log(`server-data: ${Object.keys(manifest).length} files listed${copy ? ", copied to public/server-data" : " (preview: fetched from production or GitHub)"}`);
