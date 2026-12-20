/**
 * Puts what the phone needs to recognise cards by itself where the browser can fetch it
 * (public/scan-data/, not kept in git): the art network, the picture index and its card list from
 * scanner-data/, and the text reader (Tesseract's worker, its WebAssembly core and English data)
 * from node_modules. Runs before `npm run dev` and `npm run build`.
 *
 * Each file goes in a folder named after its own contents, and the reader's files in one named after
 * theirs (manifest.json says which), so a phone downloads each file once, keeps it for good, and
 * after an update fetches only the files that changed: a new card list is 4 MB, not all 29 MB
 * (src/components/scanner/scan-data.ts, public/sw.js).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const out = path.join(root, "public", "scan-data");
const data = (name) => path.join(root, "scanner-data", name);
const mod = (...parts) => path.join(root, "node_modules", ...parts);

const files = [
  { key: "net", from: data("art-net.bin"), to: "art-net.bin" },
  { key: "index", from: data("art-index.bin"), to: "art-index.bin" },
  { key: "cards", from: data("art-cards.bin"), to: "art-cards.bin" },
  { from: mod("tesseract.js", "dist", "worker.min.js"), to: "ocr/worker.min.js" },
  // The reader picks one of these by what the phone's browser supports.
  { from: mod("tesseract.js-core", "tesseract-core-lstm.wasm.js"), to: "ocr/tesseract-core-lstm.wasm.js" },
  { from: mod("tesseract.js-core", "tesseract-core-simd-lstm.wasm.js"), to: "ocr/tesseract-core-simd-lstm.wasm.js" },
  { from: mod("tesseract.js-core", "tesseract-core-relaxedsimd-lstm.wasm.js"), to: "ocr/tesseract-core-relaxedsimd-lstm.wasm.js" },
  { from: mod("@tesseract.js-data", "eng", "4.0.0_best_int", "eng.traineddata.gz"), to: "ocr/eng.traineddata.gz" },
];

const missing = files.filter((f) => !fs.existsSync(f.from));
if (missing.length) {
  // Without them the scanner still works: every card is read by the server, as before.
  console.warn(`scan-assets: skipped, missing ${missing.map((f) => path.relative(root, f.from)).join(", ")}`);
  fs.rmSync(path.join(out, "manifest.json"), { force: true });
  process.exit(0);
}

// Rows added to the index since its whitening (build-art-index.mts --append): a phone with an earlier
// index rebuilds the new one from these instead of downloading it all again.
if (fs.existsSync(data("art-added.bin"))) files.push({ key: "added", from: data("art-added.bin"), to: "art-added.bin" });

const sources = files.map((f) => ({ ...f, bytes: fs.readFileSync(f.from) }));
/** The JSON header of an index or added-rows file. */
const headerOf = (bytes) => JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString());
const digest = (parts) => {
  const hash = crypto.createHash("sha256");
  for (const f of parts) hash.update(f.to).update(f.bytes);
  return hash.digest("hex").slice(0, 16);
};
const version = digest(sources);
const reader = sources.filter((f) => !f.key);
const ocrDir = digest(reader);

// Each folder's addresses never change, so the phone can keep what's in them for good.
const write = (folder, name, bytes) => {
  const dest = path.join(out, folder, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest) || fs.statSync(dest).size !== bytes.length) fs.writeFileSync(dest, bytes);
};
const manifest = { version, base: "/scan-data/", ocr: `/scan-data/${ocrDir}/ocr/`, ocrFiles: {} };
const folders = new Set([ocrDir]);
for (const f of sources) {
  if (f.key) {
    const folder = digest([f]);
    folders.add(folder);
    write(folder, f.to, f.bytes);
    manifest[f.key] = { path: `${folder}/${f.to}`, bytes: f.bytes.length };
    if (f.key === "index") {
      const h = headerOf(f.bytes);
      // What a rebuilt copy must come out as (scan-data.ts checks it before keeping it).
      Object.assign(manifest.index, { builtAt: h.builtAt, whitening: h.whitening ?? h.builtAt, sha256: crypto.createHash("sha256").update(f.bytes).digest("hex") });
    }
    if (f.key === "added") manifest.added.whitening = headerOf(f.bytes).whitening;
  } else {
    write(ocrDir, f.to, f.bytes);
    manifest.ocrFiles[path.basename(f.to)] = f.bytes.length;
  }
}
for (const entry of fs.readdirSync(out)) {
  if (entry !== "manifest.json" && !folders.has(entry)) fs.rmSync(path.join(out, entry), { recursive: true, force: true });
}
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest));
console.log(`scan-assets: public/scan-data ready (${version})`);
