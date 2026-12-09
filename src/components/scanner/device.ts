/**
 * Recognising cards on the phone itself, so a scan doesn't wait on the network.
 *
 * What it needs is fetched once and kept on the device (about 22 MB, plus 7 MB for the text
 * reader): the art network, the index of every printing's artwork and what those printings are
 * (public/scan-data/, made by scripts/scan-assets.mjs). The picture runs in a worker
 * (art.worker.ts), the collector line is read by Tesseract's own worker, and identifyQuick
 * (src/scanner/identify.ts) answers only when the two settle the card between them. Everything
 * else still goes to the server, which reads the card in full as before.
 */
import { artIndexIds, artInput, type ArtMatch } from "@/scanner/artindex";
import { DeviceCards } from "@/scanner/devicecards";
import { type ArtEvidence, identifyQuick, type QuickOutcome, type RecognizerDeps } from "@/scanner/identify";
import type { RGBAImage } from "@/scanner/image";
import { tesseractEngine, type OcrEngine, type TesseractWorkerLike } from "@/scanner/ocr";
import type { ArtWorkerReply, ArtWorkerRequest } from "./art.worker";

/** Shared with the service worker, which serves these files from it (public/sw.js). */
const CACHE = "tutor-data-v1";
const MANIFEST_URL = "/scan-data/manifest.json";
/** Printings compared by picture (as the server does: every same-art reprint of a card). */
const MATCHES = 100;

interface Manifest {
  version: string;
  base: string;
  ocr: string;
  net: { path: string; bytes: number };
  index: { path: string; bytes: number };
  cards: { path: string; bytes: number };
}

export type DeviceProgress =
  | { stage: "fetching"; loaded: number; total: number }
  | { stage: "starting" }
  | { stage: "ready" }
  /** Not available here (old browser, data saver, offline with nothing kept, a failed download): the server reads every card. */
  | { stage: "off"; reason: string };

const hasCaches = () => typeof caches !== "undefined";

async function openCache(): Promise<Cache | null> {
  try {
    return hasCaches() ? await caches.open(CACHE) : null;
  } catch {
    return null;
  }
}

/** Which files to use: the server's list, or the one kept from last time when there's no connection. */
async function loadManifest(cache: Cache | null): Promise<Manifest | null> {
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

/** A file from the device, or fetched (reporting bytes as they arrive) and kept. */
async function keptFile(cache: Cache | null, url: string, onBytes: (n: number) => void): Promise<ArrayBuffer> {
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) {
    const buf = await hit.arrayBuffer();
    onBytes(buf.byteLength);
    return buf;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  let buf: ArrayBuffer;
  const reader = res.body?.getReader();
  if (reader) {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      onBytes(value.length);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length;
    }
    buf = all.buffer;
  } else {
    buf = await res.arrayBuffer();
    onBytes(buf.byteLength);
  }
  // A full device just doesn't keep it: it's fetched again next time.
  await cache?.put(url, new Response(buf.slice(0), { headers: { "content-type": "application/octet-stream" } })).catch(() => {});
  return buf;
}

/** Drops files kept for an earlier version. */
async function dropOldVersions(cache: Cache | null, manifest: Manifest) {
  try {
    for (const req of (await cache?.keys()) ?? []) {
      const p = new URL(req.url).pathname;
      if (p.startsWith("/scan-data/") && p !== MANIFEST_URL && !p.startsWith(manifest.base)) await cache!.delete(req);
    }
  } catch {
    // not worth failing over
  }
}

class ArtWorker {
  private seq = 0;
  private readonly waiting = new Map<number, { resolve: (r: { matches: ArtMatch[] }) => void; reject: (e: Error) => void }>();
  width = 0;
  height = 0;
  builtAt = "";

  private constructor(private readonly worker: Worker) {}

  static start(net: ArrayBuffer, index: ArrayBuffer): Promise<ArtWorker> {
    const worker = new Worker(new URL("./art.worker.ts", import.meta.url));
    const self = new ArtWorker(worker);
    return new Promise((resolve, reject) => {
      worker.onerror = (e) => {
        reject(new Error(e.message || "The picture worker couldn't start"));
        self.failAll(new Error("The picture worker stopped"));
      };
      worker.onmessage = (e: MessageEvent<ArtWorkerReply>) => {
        const m = e.data;
        if (m.type === "ready") {
          self.width = m.width;
          self.height = m.height;
          self.builtAt = m.builtAt;
          resolve(self);
        } else if (m.type === "matches") {
          self.waiting.get(m.id)?.resolve({ matches: m.matches });
          self.waiting.delete(m.id);
        } else if (m.id === undefined) {
          reject(new Error(m.message));
        } else {
          self.waiting.get(m.id)?.reject(new Error(m.message));
          self.waiting.delete(m.id);
        }
      };
      const init: ArtWorkerRequest = { type: "init", net, index };
      worker.postMessage(init, [net, index]);
    });
  }

  match(art: RGBAImage, k: number): Promise<{ matches: ArtMatch[] }> {
    const id = ++this.seq;
    // A copy the worker can take (the card it was cut from is still needed here).
    const pixels = art.data.buffer.slice(art.data.byteOffset, art.data.byteOffset + art.data.byteLength) as ArrayBuffer;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      const req: ArtWorkerRequest = { type: "match", id, pixels, k };
      this.worker.postMessage(req, [pixels]);
    });
  }

  private failAll(e: Error) {
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
  }

  stop() {
    this.worker.terminate();
    this.failAll(new Error("stopped"));
  }
}

async function startOcr(manifest: Manifest): Promise<OcrEngine> {
  const { createWorker } = await import("tesseract.js");
  const at = (p: string) => new URL(p, window.location.origin).href;
  const dir = at(manifest.ocr).replace(/\/$/, "");
  const worker = await createWorker("eng", 1, { workerPath: `${dir}/worker.min.js`, corePath: dir, langPath: dir, gzip: true, workerBlobURL: false });
  return tesseractEngine(worker as unknown as TesseractWorkerLike, (bmp) => new Blob([bmp as BlobPart], { type: "image/bmp" }));
}

export class DeviceScanner {
  private readonly deps: RecognizerDeps;

  private constructor(
    readonly cards: DeviceCards,
    private readonly art: ArtWorker,
    private readonly ocr: OcrEngine,
  ) {
    this.deps = {
      ocr,
      // The phone keeps no list of every name: a card that must be read by its title goes to the server.
      names: () => Promise.reject(new Error("No name list on this device")),
      lookup: cards,
      art: async (card) => (await art.match(artInput(card, art.width, art.height), MATCHES)).matches,
      loadImage: () => Promise.reject(new Error("No image downloads on this device")),
    };
  }


  /**
   * Fetches (or finds on the device) what recognition needs and starts it. Null when it can't run
   * here; `onProgress` says why, and how the download is going.
   */
  static async start(onProgress: (p: DeviceProgress) => void): Promise<DeviceScanner | null> {
    const off = (reason: string) => {
      onProgress({ stage: "off", reason });
      return null;
    };
    if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") return off("unsupported");
    const cache = await openCache();
    const manifest = await loadManifest(cache);
    if (!manifest) return off("no-data");
    const parts = [manifest.net, manifest.index, manifest.cards];
    const total = parts.reduce((n, p) => n + p.bytes, 0);
    // On a data saver, don't fetch tens of megabytes unasked: only use what's already here.
    const saver = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
    if (saver) {
      const have = await Promise.all(parts.map((p) => cache?.match(manifest.base + p.path).catch(() => undefined)));
      if (have.some((h) => !h)) return off("data-saver");
    }
    let art: ArtWorker | undefined;
    try {
      let loaded = 0;
      onProgress({ stage: "fetching", loaded, total });
      const onBytes = (n: number) => {
        loaded += n;
        onProgress({ stage: "fetching", loaded: Math.min(loaded, total), total });
      };
      const [net, index, cardsFile] = await Promise.all(parts.map((p) => keptFile(cache, manifest.base + p.path, onBytes)));
      onProgress({ stage: "starting" });
      const { header, ids } = artIndexIds(index);
      const cards = new DeviceCards(cardsFile, ids);
      if (cards.header.index !== header.builtAt) throw new Error("The card list and the picture index are not a pair");
      const starting = ArtWorker.start(net, index);
      // If the text reader fails to start, the picture worker is still stopped below.
      void starting.then((w) => (art = w)).catch(() => {});
      const [worker, ocr] = await Promise.all([starting, startOcr(manifest)]);
      void dropOldVersions(cache, manifest);
      onProgress({ stage: "ready" });
      return new DeviceScanner(cards, worker, ocr);
    } catch (e) {
      art?.stop();
      console.warn("Scanner: recognising on this device is off:", e);
      return off(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * The quick answer for a flattened card (see identifyQuick). `stop` is asked once the picture has
   * been looked at, before any reading: return true to leave it there (the same card as last time).
   */
  identify(card: RGBAImage, stop?: (art: ArtEvidence | undefined) => boolean): Promise<QuickOutcome> {
    return identifyQuick(card, this.deps, stop);
  }

  stop() {
    this.art.stop();
    void this.ocr.terminate().catch(() => {});
  }
}
