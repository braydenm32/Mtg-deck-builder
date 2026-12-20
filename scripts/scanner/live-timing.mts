/**
 * Times the live scanner per card, as a phone would use it, in headless Chromium with a fake camera.
 *
 *   npx tsx scripts/scanner/live-timing.mts make [dir=data/scan-real] [--out=/tmp/scan-live.mjpeg] [--only=Name,Name]
 *   npx tsx scripts/scanner/live-timing.mts run --url=http://localhost:3000 [--video=/tmp/scan-live.mjpeg] [--loops=1]
 *
 * make: turns real photos (and their expected.json) into a 1080x1920 motion-JPEG "camera": for each
 *   card, an empty cloth, the card sliding in blurred, then held in the guide with hand tremor for
 *   4.5 s, then gone. Chromium plays it at 30 frames a second.
 * run: opens /scan in Chromium fed that video (getUserMedia asked for 1080x1920, as a phone held
 *   upright), with localStorage "scanner.debug" on, and logs for each card the time from it appearing
 *   in the camera's view to "Saving…" (added) or to it waiting in "to check", and where it was read
 *   (on the device, or by the server). Needs a running app (`npm run build && npx next start`) whose
 *   database has the card data, and Playwright with Chromium (not a dependency of this app).
 *
 * The first loop includes the fast-scanning download and start-up; later loops are what a scanning
 * session feels like. Timings are of this machine, not a phone (a phone's processor is slower).
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import sharp from "sharp";
import { decodeImage } from "../../src/scanner/server";
import { extractCard } from "../../src/scanner/identify";

const [mode = "run", ...rest] = process.argv.slice(2);
const arg = (name: string, fallback?: string) => rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const W = 1080;
const H = 1920;
const FPS = 30;

interface Expected { file: string; name: string; set: string; cn: string; lang: string; finish: string }

/** A dark cloth like the one in the photos. */
async function cloth(seed: number): Promise<Buffer> {
  const px = Buffer.alloc(W * H * 3);
  let s = seed * 9301 + 49297;
  for (let i = 0; i < W * H; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const v = 30 + ((s >> 16) % 10);
    px[i * 3] = v;
    px[i * 3 + 1] = v;
    px[i * 3 + 2] = v + 4;
  }
  return sharp(px, { raw: { width: W, height: H, channels: 3 } }).blur(1.2).raw().toBuffer();
}

/** The photo scaled so its card sits in the scan page's guide (as real-eval.mts --live does), raw RGB. */
async function held(raw: Buffer): Promise<Buffer> {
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
  return sharp(padded).extract({ left: left + pad.left, top: top + pad.top, width: W, height: H }).removeAlpha().raw().toBuffer();
}

/** `frame` moved by (dx, dy), the uncovered edge filled with cloth, optionally blurred, as a JPEG. */
async function shifted(frame: Buffer, bg: Buffer, dx: number, dy: number, blur = 0): Promise<Buffer> {
  const out = Buffer.from(bg);
  for (let y = 0; y < H; y++) {
    const sy = y - dy;
    if (sy < 0 || sy >= H) continue;
    const x0 = Math.max(0, dx);
    const x1 = Math.min(W, W + dx);
    if (x1 <= x0) continue;
    frame.copy(out, (y * W + x0) * 3, (sy * W + x0 - dx) * 3, (sy * W + x1 - dx) * 3);
  }
  let img = sharp(out, { raw: { width: W, height: H, channels: 3 } });
  if (blur) img = img.blur(blur);
  return img.jpeg({ quality: 72 }).toBuffer();
}

async function make() {
  const dir = rest.find((a) => !a.startsWith("--")) ?? path.join("data", "scan-real");
  const out = arg("out", "/tmp/scan-live.mjpeg")!;
  const only = arg("only")?.split(",");
  let cards: Expected[] = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
  if (only) cards = only.map((n) => cards.find((c) => c.name.startsWith(n))!).filter(Boolean);
  const fd = fs.openSync(out, "w");
  const order: string[] = [];
  let frames = 0;
  const put = (jpeg: Buffer) => {
    fs.writeSync(fd, jpeg);
    frames++;
  };
  for (const [k, c] of cards.entries()) {
    const bg = await cloth(k + 1);
    const empty = await sharp(bg, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 72 }).toBuffer();
    const card = await held(fs.readFileSync(path.join(dir, c.file)));
    for (let i = 0; i < FPS * 1.2; i++) put(empty);
    // Slides in from the right over 0.3 s, blurred by the motion.
    for (let i = 0; i < 9; i++) put(await shifted(card, bg, Math.round(((9 - i) / 9) * 700), 0, 6 - i * 0.5));
    // Held: a few pixels of tremor.
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < FPS * 4.5; i++) {
      sx = Math.max(-6, Math.min(6, sx + (((i * 7919) % 5) - 2)));
      sy = Math.max(-6, Math.min(6, sy + (((i * 104729) % 5) - 2)));
      put(await shifted(card, bg, sx, sy));
    }
    order.push(c.name);
    console.log(`${c.name}: ${frames} frames so far`);
  }
  fs.closeSync(fd);
  fs.writeFileSync(`${out}.json`, JSON.stringify(order));
  console.log(`${out}: ${frames} frames (${(frames / FPS).toFixed(1)} s), ${(fs.statSync(out).size / 1e6).toFixed(0)} MB`);
}

async function run() {
  const url = arg("url", "http://localhost:3000")!;
  const video = arg("video", "/tmp/scan-live.mjpeg")!;
  const loops = Number(arg("loops", "1"));
  const names: string[] = JSON.parse(fs.readFileSync(`${video}.json`, "utf8"));
  const seconds = (names.length * (1.2 + 0.3 + 4.5)) * loops + 2;
  let chromium: typeof import("playwright").chromium;
  try {
    // Through require, so NODE_PATH can point at a Playwright installed elsewhere.
    ({ chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright"));
  } catch {
    console.error("Needs Playwright with Chromium (npm i -g playwright && npx playwright install chromium).");
    process.exit(1);
  }
  const browser = await chromium.launch({
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${video}`],
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, permissions: ["camera"] });
  // As a string: functions compiled by tsx carry helpers the page doesn't have.
  await context.addInitScript(`
    localStorage.setItem("scanner.debug", "1");
    // A phone held upright: ask for the portrait frame the fake camera plays.
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => gum({ ...c, video: { width: { ideal: 1080 }, height: { ideal: 1920 } } });
    // When a card comes into view: the middle of the frame turns from plain dark cloth to a busy card.
    const probe = document.createElement("canvas");
    probe.width = 16;
    probe.height = 16;
    let present = false;
    const look = () => {
      const v = document.querySelector("video");
      if (v && v.videoWidth) {
        const g = probe.getContext("2d", { willReadFrequently: true });
        g.drawImage(v, v.videoWidth * 0.4, v.videoHeight * 0.4, v.videoWidth * 0.2, v.videoHeight * 0.2, 0, 0, 16, 16);
        const d = g.getImageData(0, 0, 16, 16).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
        const now = sum / (d.length / 4) / 3 > 60;
        if (now !== present) console.log("[timing] " + (now ? "card" : "empty") + " " + performance.now().toFixed(0));
        present = now;
      }
      setTimeout(look, 15);
    };
    look();
    let last = "";
    const watch = () => {
      // "Saving X…", or "Saved X" when the save was quicker than a look here.
      const m = /(?:Saving|Saved) ([^\\n·…]+)/.exec(document.body ? document.body.innerText : "");
      if (m && m[1] !== last) console.log("[timing] saving " + performance.now().toFixed(0) + " " + m[1]);
      if (m) last = m[1];
      // A card the scanner asks about: note when, and close the question (it waits in "to check"),
      // so the next card is read as it would be by someone who checks them all at the end.
      const close = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Close");
      if (close) {
        console.log("[timing] asked " + performance.now().toFixed(0));
        close.click();
      }
      setTimeout(watch, 15);
    };
    watch();
  `);
  const page = await context.newPage();
  const log: { t: number; text: string }[] = [];
  page.on("console", (m) => {
    const text = m.text();
    const t = Number(/^\[timing\] \w+ (\d+)/.exec(text)?.[1]);
    if (text.startsWith("[timing]") || text.startsWith("[scanner]")) log.push({ t: Number.isFinite(t) ? t : NaN, text });
  });
  await page.goto(`${url}/scan`);
  await page.waitForTimeout(seconds * 1000);
  // Pair each card's appearance with what came of it before the next one.
  let card = -1;
  let since = 0;
  let outcome = "";
  let where = "";
  const rows: string[] = [];
  const flush = () => {
    if (card >= 0) rows.push(`${names[card % names.length].padEnd(30)} ${outcome || "nothing within 4.5 s"}${where ? ` (${where})` : ""}`);
  };
  for (const { t, text } of log) {
    if (text.startsWith("[timing] card")) {
      flush();
      card++;
      since = t;
      outcome = "";
      where = "";
    } else if (text.startsWith("[timing] saving") && card >= 0 && !outcome) {
      // Only this card's own save (a slow answer for the one before can land now).
      const saved = text.split(" ").slice(3).join(" ");
      const own = names[card % names.length].split(/[ ,]/)[0];
      if (saved.startsWith(own)) outcome = `${((t - since) / 1000).toFixed(2)} s to "Saving"`;
    } else if (text.startsWith("[timing] asked") && card >= 0 && !outcome) {
      outcome = `${((t - since) / 1000).toFixed(2)} s to a question`;
    } else if (text.includes("to the server") && card >= 0 && !where) {
      where = "server";
    } else if (/look \d+ settled/.test(text) && card >= 0 && !where && text.includes(names[card % names.length].split(/[ ,]/)[0])) {
      where = "on the device";
    } else if (text.includes("on this device:")) {
      rows.push(`  (${text.replace("[scanner] ", "")})`);
    }
  }
  flush();
  if (rest.includes("--raw")) console.log(log.map((l) => l.text).join("\n"));
  console.log(rows.join("\n"));
  await browser.close();
}

if (mode === "make") await make();
else await run();
process.exit(0);
