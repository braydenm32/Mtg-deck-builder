/**
 * Puts what the phone needs to recognise cards by itself where the browser can fetch it
 * (public/scan-data/, not kept in git): the art network, the picture index and its card list from
 * scanner-data/, and the text reader (Tesseract's worker, its WebAssembly core and English data)
 * from node_modules. Runs before `npm run dev` and `npm run build`.
 *
 * They go in a folder named after their contents (manifest.json says which), so a phone downloads
 * each file once, keeps it for good, and fetches again only after something changed
 * (src/components/scanner/device.ts, public/sw.js).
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

const sources = files.map((f) => ({ ...f, bytes: fs.readFileSync(f.from) }));
const hash = crypto.createHash("sha256");
for (const f of sources) hash.update(f.to).update(f.bytes);
const version = hash.digest("hex").slice(0, 16);

// Each version has its own folder, so its addresses never change and can be kept by the phone for good.
const dir = path.join(out, version);
fs.mkdirSync(path.join(dir, "ocr"), { recursive: true });
const manifest = { version, base: `/scan-data/${version}/`, ocr: `/scan-data/${version}/ocr/` };
for (const f of sources) {
  const dest = path.join(dir, f.to);
  if (!fs.existsSync(dest) || fs.statSync(dest).size !== f.bytes.length) fs.writeFileSync(dest, f.bytes);
  if (f.key) manifest[f.key] = { path: f.to, bytes: f.bytes.length };
}
for (const entry of fs.readdirSync(out)) {
  if (entry !== version) fs.rmSync(path.join(out, entry), { recursive: true, force: true });
}
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest));
console.log(`scan-assets: public/scan-data/${version} ready`);
