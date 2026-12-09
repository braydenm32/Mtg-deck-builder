/**
 * Picture recognition on the phone, off the page's own thread: the art network and the index of
 * every printing's artwork (src/scanner/artnet.ts, artindex.ts), the same code the server runs.
 * The page sends a card's art, already cut out and sized; the closest printings come back.
 */
import { ArtIndex, type ArtMatch } from "@/scanner/artindex";
import { ArtNet } from "@/scanner/artnet";

export type ArtWorkerRequest =
  | { type: "init"; net: ArrayBuffer; index: ArrayBuffer }
  /** `pixels`: RGBA of the art at the network's input size. */
  | { type: "match"; id: number; pixels: ArrayBuffer; k: number };

export type ArtWorkerReply =
  | { type: "ready"; width: number; height: number; count: number; net: string; builtAt: string }
  | { type: "matches"; id: number; matches: ArtMatch[]; ms: number }
  | { type: "error"; id?: number; message: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<ArtWorkerRequest>) => void) | null; postMessage(reply: ArtWorkerReply): void };

let net: ArtNet | undefined;
let index: ArtIndex | undefined;

scope.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      net = new ArtNet(m.net);
      index = new ArtIndex(m.index);
      scope.postMessage({ type: "ready", width: net.width, height: net.height, count: index.size, net: index.header.net, builtAt: index.header.builtAt });
    } else if (m.type === "match") {
      if (!net || !index) throw new Error("Not ready");
      const t = performance.now();
      const vector = index.vector(net.embed(new Uint8ClampedArray(m.pixels)));
      const matches = index.search(vector, m.k);
      scope.postMessage({ type: "matches", id: m.id, matches, ms: performance.now() - t });
    }
  } catch (err) {
    scope.postMessage({ type: "error", id: m.type === "match" ? m.id : undefined, message: err instanceof Error ? err.message : String(err) });
  }
};
