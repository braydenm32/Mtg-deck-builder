/**
 * Recognising cards on the phone itself, so a scan doesn't wait on the network.
 *
 * What it needs is fetched once and kept on the device (about 22 MB, plus 7 MB for the text
 * reader): the art network, the index of every printing's artwork and what those printings are
 * (public/scan-data/, made by scripts/scan-assets.mjs; scan-data.ts fetches and keeps them, often
 * before the Scan page is even opened). The picture runs in a worker
 * (art.worker.ts), the collector line is read by Tesseract's own worker, and identifyQuick
 * (src/scanner/identify.ts) answers only when the two settle the card between them. Everything
 * else still goes to the server, which reads the card in full as before. Once started it stays
 * ready for a few minutes after leaving the Scan page.
 */
import { artIndexIds, artInput, type ArtMatch } from "@/scanner/artindex";
import { DeviceCards } from "@/scanner/devicecards";
import { type ArtEvidence, identifyQuick, type QuickOptions, type QuickOutcome, type RecognizerDeps } from "@/scanner/identify";
import { createRGBA, type RGBAImage } from "@/scanner/image";
import { NameIndex } from "@/scanner/names";
import { tesseractEngine, type OcrEngine, type TesseractWorkerLike } from "@/scanner/ocr";
import type { ArtWorkerReply, ArtWorkerRequest } from "./art.worker";
import { dataFiles, dataSaver, dropOldVersions, keptDataFile, loadManifest, type Manifest, openCache } from "./scan-data";

/** Printings compared by picture (as the server does: every same-art reprint of a card). */
const MATCHES = 100;
/** How long recognition stays ready after leaving the Scan page, so coming back doesn't start it again. */
const KEEP_WARM_MS = 3 * 60_000;

export type DeviceProgress =
  | { stage: "fetching"; loaded: number; total: number }
  | { stage: "starting" }
  | { stage: "ready" }
  /** Not available here (old browser, data saver, offline with nothing kept, a failed download): the server reads every card. */
  | { stage: "off"; reason: string };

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

/** The one recogniser of this page, kept between visits to the Scan page (see KEEP_WARM_MS). */
let current: DeviceScanner | null = null;
let starting: { done: Promise<DeviceScanner | null>; listeners: Set<(p: DeviceProgress) => void> } | null = null;

export class DeviceScanner {
  private readonly deps: RecognizerDeps;
  private names?: NameIndex;
  private broken = false;
  private idle?: ReturnType<typeof setTimeout>;

  private constructor(
    readonly cards: DeviceCards,
    private readonly art: ArtWorker,
    private readonly ocr: OcrEngine,
  ) {
    this.deps = {
      ocr,
      // Every card name the card list knows, for a card whose picture isn't sure (built when first needed).
      names: async () => this.nameIndex(),
      lookup: cards,
      art: async (card) => (await art.match(artInput(card, art.width, art.height), MATCHES)).matches,
      loadImage: () => Promise.reject(new Error("No image downloads on this device")),
    };
  }

  private nameIndex(): NameIndex {
    this.names ??= new NameIndex(new Set(this.cards.header.cards.map(([, name]) => name)));
    return this.names;
  }

  /**
   * Fetches (or finds on the device) what recognition needs and starts it, or hands back the one
   * already running. Null when it can't run here; `onProgress` says why, and how the download is going.
   */
  static async start(onProgress: (p: DeviceProgress) => void): Promise<DeviceScanner | null> {
    if (current && !current.broken) {
      clearTimeout(current.idle);
      onProgress({ stage: "ready" });
      return current;
    }
    if (starting) {
      starting.listeners.add(onProgress);
      return starting.done;
    }
    const listeners = new Set([onProgress]);
    const done = DeviceScanner.boot((p) => listeners.forEach((l) => l(p)));
    starting = { done, listeners };
    try {
      current = await done;
      return current;
    } finally {
      starting = null;
    }
  }

  private static async boot(onProgress: (p: DeviceProgress) => void): Promise<DeviceScanner | null> {
    const off = (reason: string) => {
      onProgress({ stage: "off", reason });
      return null;
    };
    if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") return off("unsupported");
    const cache = await openCache();
    const manifest = await loadManifest(cache);
    if (!manifest) return off("no-data");
    const parts = dataFiles(manifest);
    const total = parts.reduce((n, p) => n + p.bytes, 0);
    // On a data saver, don't fetch tens of megabytes unasked: only use what's already here.
    if (dataSaver()) {
      const have = await Promise.all(parts.map((p) => cache?.match(p.url).catch(() => undefined)));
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
      const [net, index, cardsFile] = await Promise.all(parts.map((p) => keptDataFile(cache, manifest, p, onBytes)));
      onProgress({ stage: "starting" });
      const { header, ids } = artIndexIds(index);
      const cards = new DeviceCards(cardsFile, ids);
      if (cards.header.index !== header.builtAt) throw new Error("The card list and the picture index are not a pair");
      const picture = ArtWorker.start(net, index);
      // If the text reader fails to start, the picture worker is still stopped below.
      void picture.then((w) => (art = w)).catch(() => {});
      const reader = startOcr(manifest);
      // While the workers start: the card list's lookups by name and by set (built on first use).
      void cards.printingsByName("Sol Ring");
      void cards.bySetAndNumber("c21", "263");
      const [worker, ocr] = await Promise.all([picture, reader]);
      void dropOldVersions(cache, manifest);
      const scanner = new DeviceScanner(cards, worker, ocr);
      await scanner.warmUp();
      onProgress({ stage: "ready" });
      return scanner;
    } catch (e) {
      art?.stop();
      console.warn("Scanner: recognising on this device is off:", e);
      return off(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * The first picture match and the first read each take longer (code compiled, the reader's model
   * set up): do one of each on a blank card now, not on the first real one. The name list is built
   * once the page is idle.
   */
  private async warmUp() {
    const blank = createRGBA(630, 880);
    blank.data.fill(128);
    // A few dark strokes on white for the reader (a blank image makes it print a page of statistics).
    const strokes = { width: 96, height: 32, data: new Uint8ClampedArray(96 * 32).map((_, i) => ((i % 96) % 12 < 3 && i > 96 * 6 && i < 96 * 26 ? 0 : 255)) };
    await Promise.all([this.deps.art!(blank), this.ocr.recognize(strokes, { mode: "line" })]).catch(() => {});
    setTimeout(() => this.nameIndex(), 1000);
  }

  /**
   * The quick answer for a flattened card (see identifyQuick). `stop` is asked once the picture has
   * been looked at, before any reading: return true to leave it there (the same card as last time).
   */
  async identify(card: RGBAImage, stop?: (art: ArtEvidence | undefined) => boolean, opts?: Omit<QuickOptions, "stop">): Promise<QuickOutcome> {
    try {
      return await identifyQuick(card, this.deps, { ...opts, stop });
    } catch (e) {
      // Its worker died, say: the next visit starts a new one.
      this.broken = true;
      throw e;
    }
  }

  /** Done with it for now: it stays ready for a few minutes in case the Scan page opens again. */
  stop() {
    clearTimeout(this.idle);
    if (this.broken || current !== this) return this.end();
    this.idle = setTimeout(() => this.end(), KEEP_WARM_MS);
  }

  private end() {
    if (current === this) current = null;
    this.art.stop();
    void this.ocr.terminate().catch(() => {});
  }
}
