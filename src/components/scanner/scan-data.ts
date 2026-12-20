/**
 * The files the phone recognises cards with (public/scan-data/, made by scripts/scan-assets.mjs): the
 * art network, the picture index, its card list and the text reader. About 29 MB, fetched once and
 * kept in the "tutor-data-v1" cache.
 *
 * - Each file has its own address named after its contents, so after an update the phone fetches only
 *   the files that changed (usually the card list), and a kept file is never stale.
 * - Downloads go in 2 MB pieces (HTTP ranges), each kept as it arrives: a download cut short (the
 *   page closed, the signal lost) carries on where it stopped next time.
 * - After the weekly update adds a new set's pictures to the index, a phone that has the previous
 *   index fetches only the added rows (art-added.bin, tens of kB) and rebuilds the new index from
 *   them, checked against the manifest's checksum (`keptIndex`).
 * - `prefetchScanData` gets them ahead of time, when the app is open on Wi-Fi or when the Scan page
 *   opens, so the first card of a visit doesn't wait for them. It never fetches on a data saver.
 *
 * The app shell loads this on its own (a small chunk): it uses only the index's file format, not the recogniser.
 */
import { decodeArtRows, mergeArtIndex, whiteningOf, type ArtIndexHeader } from "@/scanner/artindex";


/** Shared with the service worker, which serves the reader's files from it (public/sw.js). */
export const CACHE = "tutor-data-v1";
export const MANIFEST_URL = "/scan-data/manifest.json";
/** Size of each piece of a download (also the most a cut-short download loses). */
export const PIECE = 2 * 1024 * 1024;

export interface ManifestFile {
  path: string;
  bytes: number;
}

export interface Manifest {
  version: string;
  /** Prefix of every `path` below. */
  base: string;
  /** Folder of the text reader's files (Tesseract looks them up by name there). */
  ocr: string;
  /** The reader's files and sizes, by name (manifests from before 20 Dec 2026 don't list them). */
  ocrFiles?: Record<string, number>;
  net: ManifestFile;
  /** With what a rebuilt copy must come out as (manifests from before 20 Dec 2026 have neither). */
  index: ManifestFile & { builtAt?: string; whitening?: string; sha256?: string };
  cards: ManifestFile;
  /** Rows added to the index since its whitening was computed, when there are any. */
  added?: ManifestFile & { whitening: string };
}

type Connection = { saveData?: boolean; type?: string; effectiveType?: string };
const connection = (): Connection | undefined => (typeof navigator === "undefined" ? undefined : (navigator as Navigator & { connection?: Connection }).connection);

/** The browser's data saver is on: fetch nothing big unasked. */
export const dataSaver = () => !!connection()?.saveData;

/**
 * Whether a big download is fine without asking: Wi-Fi or a wired connection, or, where the browser
 * says only how fast it is, a fast one. Unknown (iPhones say nothing) counts as no.
 */
export function roomyConnection(): boolean {
  const c = connection();
  if (!c || c.saveData) return false;
  if (c.type) return c.type === "wifi" || c.type === "ethernet";
  return c.effectiveType === "4g";
}

export async function openCache(): Promise<Cache | null> {
  try {
    return typeof caches !== "undefined" ? await caches.open(CACHE) : null;
  } catch {
    return null;
  }
}

/** Which files to use: the server's list, or the one kept from last time when there's no connection. */
export async function loadManifest(cache: Cache | null): Promise<Manifest | null> {
  try {
    const res = await fetch(MANIFEST_URL, { cache: "no-store" });
    if (res.ok) {
      const text = await res.text();
      const m = JSON.parse(text) as Manifest;
      if (m.version && m.net && m.index && m.cards) {
        await cache?.put(MANIFEST_URL, new Response(text, { headers: { "content-type": "application/json" } })).catch(() => {});
        return m;
      }
    }
    // The server answered, and has no scan data (a build without it): don't use an old copy.
    if (res.status === 404) return null;
  } catch {
    // offline: fall through to the kept copy
  }
  try {
    const kept = await cache?.match(MANIFEST_URL);
    return kept ? ((await kept.json()) as Manifest) : null;
  } catch {
    return null;
  }
}

/** Reads a response's body, reporting bytes as they arrive. */
async function readBody(res: Response, onBytes: (n: number) => void): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    onBytes(buf.byteLength);
    return buf;
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
    onBytes(value.length);
  }
  return join(parts, size);
}

function join(parts: Uint8Array[], size = parts.reduce((n, p) => n + p.length, 0)): Uint8Array {
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

const pieceKey = (url: string, i: number) => `${url}?piece=${i}`;
/** Kept as a response the browser will also run as a script, for the reader's worker and core. */
const kept = (url: string, buf: Uint8Array) =>
  new Response(buf.slice(0), { headers: { "content-type": /\.js$/.test(new URL(url, "http://x").pathname) ? "text/javascript" : "application/octet-stream" } });

/**
 * Fetches a file in pieces, keeping each as it arrives (see the top of this file). A server that
 * doesn't do ranges sends the whole file to the first request, which is taken as it is.
 */
async function fetchInPieces(cache: Cache | null, url: string, bytes: number, onBytes: (n: number) => void): Promise<Uint8Array> {
  const count = Math.max(1, Math.ceil(bytes / PIECE));
  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const piece = await cache?.match(pieceKey(url, i)).catch(() => undefined);
    if (piece) {
      const buf = new Uint8Array(await piece.arrayBuffer());
      onBytes(buf.byteLength);
      parts.push(buf);
      continue;
    }
    const start = i * PIECE;
    const end = Math.min(bytes, start + PIECE) - 1;
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (res.status === 200) {
      // No ranges here: this is the whole file (what was counted from kept pieces is counted again).
      return readBody(res, onBytes);
    }
    if (res.status !== 206) throw new Error(`${url}: ${res.status}`);
    const buf = await readBody(res, onBytes);
    if (buf.byteLength !== end - start + 1) throw new Error(`${url}: a piece came back the wrong size`);
    // A full device just doesn't keep it: it's fetched again next time.
    await cache?.put(pieceKey(url, i), kept(url, buf)).catch(() => {});
    parts.push(buf);
  }
  return join(parts);
}

/** Downloads under way in this page, so the app shell's early start and the scan page share one. */
const underway = new Map<string, { done: Promise<ArrayBuffer>; listeners: Set<(n: number) => void> }>();

/**
 * A file from the device, or fetched (reporting bytes as they arrive, resuming a download cut short)
 * and kept. `bytes`: its size from the manifest.
 */
export async function keptFile(cache: Cache | null, url: string, bytes: number, onBytes: (n: number) => void): Promise<ArrayBuffer> {
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) {
    const buf = await hit.arrayBuffer();
    onBytes(buf.byteLength);
    return buf;
  }
  let job = underway.get(url);
  if (job) {
    // Joining a download that's already going: count what it has so far as one step.
    job.listeners.add(onBytes);
    return job.done;
  }
  const listeners = new Set([onBytes]);
  const done = (async () => {
    try {
      const buf = await fetchInPieces(cache, url, bytes, (n) => listeners.forEach((l) => l(n)));
      await cache?.put(url, kept(url, buf)).catch(() => {});
      for (let i = 0; i < Math.ceil(bytes / PIECE); i++) await cache?.delete(pieceKey(url, i)).catch(() => {});
      return buf.buffer.byteLength === buf.byteLength ? (buf.buffer as ArrayBuffer) : (buf.slice().buffer as ArrayBuffer);
    } finally {
      underway.delete(url);
    }
  })();
  job = { done, listeners };
  underway.set(url, job);
  return done;
}

/** The address of each of the recogniser's own files. */
export const dataFiles = (m: Manifest) => [m.net, m.index, m.cards].map((f) => ({ url: m.base + f.path, bytes: f.bytes }));

/** The same check tesseract.js makes (via wasm-feature-detect) to pick its WebAssembly core. */
function readerCore(): string {
  const valid = (bytes: number[]) => {
    try {
      return WebAssembly.validate(new Uint8Array(bytes));
    } catch {
      return false;
    }
  };
  const head = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10];
  if (valid([...head, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11])) return "tesseract-core-relaxedsimd-lstm.wasm.js";
  if (valid([...head, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])) return "tesseract-core-simd-lstm.wasm.js";
  return "tesseract-core-lstm.wasm.js";
}

/** The reader's files this browser will ask for (the service worker keeps them in the same cache). */
function readerFiles(m: Manifest): { url: string; bytes: number }[] {
  if (!m.ocrFiles || typeof WebAssembly === "undefined") return [];
  return ["worker.min.js", readerCore(), "eng.traineddata.gz"].filter((f) => m.ocrFiles![f]).map((f) => ({ url: new URL(m.ocr + f, location.origin).href, bytes: m.ocrFiles![f] }));
}

/** Drops files kept for an earlier version, and pieces of downloads that will never be finished. */
export async function dropOldVersions(cache: Cache | null, manifest: Manifest) {
  if (!cache) return;
  try {
    const current = new Set([...dataFiles(manifest).map((f) => f.url), ...(manifest.added ? [manifest.base + manifest.added.path] : [])]);
    for (const req of await cache.keys()) {
      const p = new URL(req.url).pathname;
      if (!p.startsWith("/scan-data/") || p === MANIFEST_URL || p.startsWith(manifest.ocr) || current.has(p)) continue;
      await cache.delete(req);
    }
  } catch {
    // not worth failing over
  }
}

const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The JSON header of a kept index file (without reading the rest). */
function indexHeader(buf: Uint8Array): ArtIndexHeader | null {
  try {
    if (String.fromCharCode(...buf.subarray(0, 4)) !== "MTGI") return null;
    const len = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, true);
    return JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + len))) as ArtIndexHeader;
  } catch {
    return null;
  }
}

/**
 * The new picture index made from one kept from an earlier update plus the rows added since (see the
 * top of this file), or null when there's no such index here or the result isn't byte for byte the
 * one the manifest names.
 */
async function indexFromEarlier(cache: Cache, m: Manifest, onBytes: (n: number) => void): Promise<ArrayBuffer | null> {
  const { added, index } = m;
  if (!added || !index.sha256 || !index.builtAt || index.whitening !== added.whitening || typeof crypto === "undefined" || !crypto.subtle) return null;
  const target = m.base + index.path;
  for (const req of await cache.keys()) {
    const p = new URL(req.url).pathname;
    if (p === target || new URL(req.url).search || !/^\/scan-data\/[^/]+\/art-index\.bin$/.test(p)) continue;
    const earlier = new Uint8Array(await ((await cache.match(req))?.arrayBuffer() ?? new ArrayBuffer(0)));
    const header = indexHeader(earlier);
    if (!header || whiteningOf(header) !== added.whitening) continue;
    try {
      const rows = decodeArtRows(await keptFile(cache, m.base + added.path, added.bytes, () => {}));
      const merged = mergeArtIndex(earlier, rows, index.builtAt);
      if (toHex(await crypto.subtle.digest("SHA-256", merged as Uint8Array<ArrayBuffer>)) !== index.sha256) return null;
      await cache.put(target, kept(target, merged)).catch(() => {});
      onBytes(merged.byteLength);
      return merged.buffer as ArrayBuffer;
    } catch (e) {
      console.warn("Scanner: couldn't update the picture index in place, fetching it whole:", e);
      return null;
    }
  }
  return null;
}

/** A recogniser file from the device: the picture index rebuilt from an earlier one when it can be, else as keptFile. */
export async function keptDataFile(cache: Cache | null, m: Manifest, file: { url: string; bytes: number }, onBytes: (n: number) => void): Promise<ArrayBuffer> {
  if (cache && file.url === m.base + m.index.path && !(await cache.match(file.url).catch(() => undefined))) {
    const rebuilt = await indexFromEarlier(cache, m, onBytes).catch(() => null);
    if (rebuilt) return rebuilt;
  }
  return keptFile(cache, file.url, file.bytes, onBytes);
}

/** The recogniser's files are all on this device already. */
export async function haveScanData(cache: Cache | null, m: Manifest): Promise<boolean> {
  if (!cache) return false;
  const kept = await Promise.all(dataFiles(m).map((f) => cache.match(f.url).catch(() => undefined)));
  return kept.every(Boolean);
}

let prefetching: Promise<boolean> | null = null;

/**
 * Gets the files onto the device ahead of a scan, without starting anything. `when`: "roomy" only on
 * Wi-Fi or similar (the app shell, once a page has settled); "scan" whenever the data saver is off
 * (the Scan page, as it opens). True when everything is here.
 */
export function prefetchScanData(when: "roomy" | "scan"): Promise<boolean> {
  if (typeof window === "undefined" || typeof caches === "undefined" || typeof Worker === "undefined") return Promise.resolve(false);
  if (dataSaver() || (when === "roomy" && !roomyConnection())) return Promise.resolve(false);
  if (!prefetching) {
    prefetching = (async () => {
      const cache = await openCache();
      const m = await loadManifest(cache);
      if (!cache || !m) return false;
      // One at a time: the reader first (small), then the recogniser's files.
      for (const f of readerFiles(m)) {
        if (!(await cache.match(f.url).catch(() => undefined))) await keptFile(cache, f.url, f.bytes, () => {});
      }
      for (const f of dataFiles(m)) await keptDataFile(cache, m, f, () => {});
      void dropOldVersions(cache, m);
      return true;
    })()
      .catch((e) => {
        console.warn("Scanner: getting fast scanning ready stopped:", e);
        return false;
      })
      .finally(() => {
        prefetching = null;
      });
  }
  return prefetching;
}
