/**
 * Measures recognition on real phone photos.
 *
 *   npm run scan:real -- [dir=data/scan-real] [--dump] [--only=<file prefix>] [--no-art] [--live] [--device]
 *
 * The folder holds photos plus expected.json:
 *   [{ "file": "x.jpg", "name": "...", "set": "neo", "cn": "59", "lang": "ja", "finish": "foil" }]
 * Each photo goes through the same path as "Scan from photos" (POST /api/scan?kind=photo).
 * --dump writes the flattened card each photo produced to <dir>/out/ for eyeballing.
 * --no-art reads every card by its text, as before picture recognition.
 * --live turns each photo into what the phone's camera sees (a 1080x1920 video frame with the card
 *   in the guide), finds the card in the small working copy as the scan page does, and reads that.
 * --device (with --live) tries the phone's own quick path first (the picture plus the collector
 *   line, against scanner-data/art-cards.bin), and only sends what that leaves to the full reader.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { openDb } from "../../src/db/client";
import { detectHeld, scaleQuad } from "../../src/components/scanner/capture";
import { artIndexIds } from "../../src/scanner/artindex";
import { DeviceCards } from "../../src/scanner/devicecards";
import { CANON_HEIGHT, CANON_WIDTH, guideRect, warpQuad, type CardDetection } from "../../src/scanner/geometry";
import { extractCard, identifyCard, identifyQuick, type RecognizerDeps, type ScanResult } from "../../src/scanner/identify";
import type { RGBAImage } from "../../src/scanner/image";
import { NameIndex } from "../../src/scanner/names";
import { decodeImage, getRecognizerDeps } from "../../src/scanner/server";

interface Expected { file: string; name: string; set: string; cn: string; lang: string; finish: string }

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--")) ?? path.join("data", "scan-real");
const dump = args.includes("--dump");
const only = args.find((a) => a.startsWith("--only="))?.slice(7);
const live = args.includes("--live") || args.includes("--device");
const device = args.includes("--device");
const expected: Expected[] = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8")).filter(
  (e: Expected) => !only || e.file.startsWith(only),
);
if (dump) fs.mkdirSync(path.join(dir, "out"), { recursive: true });

const db = await openDb();
const deps = await getRecognizerDeps(db);
if (args.includes("--no-art")) delete deps.art;
// The phone's side: the same network, index and reader, with its own card list instead of the database.
const cardsFile = path.join("scanner-data", "art-cards.bin");
const phoneCards = device ? new DeviceCards(fs.readFileSync(cardsFile), artIndexIds(fs.readFileSync(path.join("scanner-data", "art-index.bin"))).ids) : null;
// The phone's name list is the card list's own names (device.ts).
const phone: RecognizerDeps | null = phoneCards
  ? { ...deps, lookup: phoneCards, names: new NameIndex(new Set(phoneCards.header.cards.map(([, name]) => name))), loadImage: () => Promise.reject(new Error("the phone downloads no card images")) }
  : null;

let reads = 0;
if (phone) {
  const ocr = phone.ocr;
  phone.ocr = { recognize: (img, o) => (reads++, ocr.recognize(img, o)), terminate: () => ocr.terminate() };
}

/** What the phone's camera would show for this photo: a 1080x1920 frame with the card about where the guide is. */
async function liveFrame(raw: Buffer): Promise<RGBAImage> {
  const W = 1080;
  const H = 1920;
  const src = await sharp(raw).rotate().toBuffer();
  const found = extractCard(await decodeImage(src)).detection;
  const xs = found.quad.map((p) => p.x);
  const ys = found.quad.map((p) => p.y);
  const scale = (W * 0.72) / (Math.max(...xs) - Math.min(...xs));
  const meta = await sharp(src).metadata();
  const sw = Math.round(meta.width! * scale);
  const sh = Math.round(meta.height! * scale);
  const left = Math.round(((Math.max(...xs) + Math.min(...xs)) / 2) * scale - W / 2);
  const top = Math.round(((Math.max(...ys) + Math.min(...ys)) / 2) * scale - H / 2);
  const pad = { left: Math.max(0, -left), top: Math.max(0, -top), right: Math.max(0, left + W - sw), bottom: Math.max(0, top + H - sh) };
  const padded = await sharp(src).resize(sw, sh).extend({ ...pad, extendWith: "mirror" }).toBuffer();
  // Phone video is softer than a still, and compressed.
  return decodeImage(await sharp(padded).extract({ left: left + pad.left, top: top + pad.top, width: W, height: H }).jpeg({ quality: 80 }).toBuffer());
}

const s = { n: 0, card: 0, printing: 0, auto: 0, autoWrong: 0, autoWrongLang: 0, lang: 0, byArt: 0, onPhone: 0, noCard: 0 };
const times: number[] = [];
for (const e of expected) {
  const raw = fs.readFileSync(path.join(dir, e.file));
  let card: RGBAImage;
  let detection: CardDetection;
  let res: ScanResult;
  let where = "";
  let t = Date.now();
  if (live) {
    const frame = await liveFrame(raw);
    const workScale = 480 / frame.height;
    const work = await decodeImage(
      await sharp(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.length), { raw: { width: frame.width, height: frame.height, channels: 4 } })
        .resize({ height: 480, kernel: "linear" })
        .png()
        .toBuffer(),
    );
    t = Date.now();
    detection = detectHeld(work, guideRect(work.width, work.height));
    if (detection.usedGuide) s.noCard++;
    card = warpQuad(frame, scaleQuad(detection.quad, 1 / workScale), CANON_WIDTH, CANON_HEIGHT);
    reads = 0;
    // As the scan page's first look at a steady card: the collector line read alongside the picture, and the title read when the picture isn't sure.
    const quick = phone ? await identifyQuick(card, phone, { early: true, readTitle: true }) : undefined;
    const quickMs = Date.now() - t;
    if (quick?.result) {
      res = quick.result;
      where = ` | ${res.status === "matched" ? "on the phone" : "asked on the phone"} (${reads} reads, ${quickMs} ms)`;
      if (res.status === "matched") s.onPhone++;
    } else {
      // Sent as the page sends it: a JPEG of the flattened card.
      const jpeg = await sharp(Buffer.from(card.data.buffer, card.data.byteOffset, card.data.length), { raw: { width: card.width, height: card.height, channels: 4 } }).jpeg({ quality: 92 }).toBuffer();
      res = await identifyCard(await decodeImage(jpeg), deps);
      if (quick) where = ` | phone: ${quick.why} (${reads} reads, ${quickMs} ms)`;
    }
  } else {
    const resized = await sharp(raw).rotate().resize({ height: 3000, width: 3000, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 92 }).toBuffer();
    const frame = await decodeImage(resized);
    t = Date.now();
    ({ card, detection } = extractCard(frame));
    res = await identifyCard(card, deps);
  }
  times.push(Date.now() - t);
  const p = res.best?.printing;
  const cardOk = !!p && p.name.split(" // ")[0].toLowerCase() === e.name.toLowerCase();
  const printOk = cardOk && p!.set === e.set && p!.collectorNumber === e.cn;
  const lang = res.lang ?? "?";
  const finish = "nonfoil"; // not detected yet: the finish comes from the scan settings
  s.n++;
  s.card += +cardOk;
  s.printing += +printOk;
  s.lang += +(lang === e.lang);
  s.byArt += +!!res.art?.sure;
  if (res.status === "matched") {
    s.auto++;
    if (!printOk) s.autoWrong++;
    if (lang !== e.lang) s.autoWrongLang++;
  }
  const mark = printOk ? "OK  " : cardOk ? "CARD" : "MISS";
  console.log(
    `${mark} ${e.name} [${e.set} ${e.cn} ${e.lang}${e.finish === "foil" ? " foil" : ""}] -> ${res.status}: ${p ? `${p.name} [${p.set} ${p.collectorNumber}]` : "nothing"}` +
      ` | lang ${lang}${finish === "foil" ? " foil" : ""} | det ${detection.usedGuide ? "GUIDE" : detection.confidence.toFixed(2)}` +
      (res.art ? ` | art ${res.art.sure ? "SURE" : "unsure"} ${res.art.similarity.toFixed(2)} +${res.art.margin.toFixed(2)} ${JSON.stringify(res.art.name.slice(0, 24))}` : "") +
      ` | ${Date.now() - t} ms` +
      (res.ask ? ` | asks: ${res.ask}` : "") +
      where +
      ` | name(${res.read.nameConfidence.toFixed(0)}, ${(res.read.nameMatches[0]?.score ?? 0).toFixed(2)}) ${JSON.stringify(res.read.nameText.slice(0, 40))} | col ${JSON.stringify(res.read.collectorText.replace(/\n/g, " / ").slice(0, 60))}` +
      (res.read.copyrightText !== undefined ? ` | (c) ${JSON.stringify(res.read.copyrightText.replace(/\n/g, " / "))}` : ""),
  );
  if (dump) {
    await sharp(Buffer.from(card.data.buffer), { raw: { width: card.width, height: card.height, channels: 4 } })
      .jpeg()
      .toFile(path.join(dir, "out", e.file));
  }
}
const pct = (k: number) => `${k}/${s.n} (${((100 * k) / s.n).toFixed(0)}%)`;
times.sort((a, b) => a - b);
console.log(`\n${s.n} photos, median ${times[Math.floor(times.length / 2)]} ms/scan`);
console.log(`right card:     ${pct(s.card)}`);
console.log(`exact printing: ${pct(s.printing)}`);
console.log(`language:       ${pct(s.lang)}`);
console.log(`auto-added:     ${pct(s.auto)}, of which wrong printing: ${s.autoWrong}, wrong language: ${s.autoWrongLang}`);
console.log(`named by picture: ${pct(s.byArt)}`);
if (live) console.log(`card not found in the frame: ${pct(s.noCard)}`);
if (device) console.log(`settled on the phone: ${pct(s.onPhone)}`);
process.exit(0);
