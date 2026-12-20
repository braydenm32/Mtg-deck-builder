/**
 * Measures card recognition on simulated phone photos.
 *
 *   npx tsx scripts/scanner/scan-eval.mts [profile=normal] [count] [--verbose] [--device] [--old]
 *                                        [--sample=<name>] [--seed=<n>] [--out=<file>]
 *
 * Fakes a photo of each card of a sample (see simulate.mts), runs the same recogniser the app uses
 * against your local card database, and prints accuracy. Needs `npm run sync:cards` first.
 * Profiles: clean, normal (1080p, slight tilt/blur), hard (720p, more tilt/blur/noise).
 *
 * Samples are kept so a run can be repeated and compared:
 *   --sample=<name> reads the list of printings in scripts/scanner/samples/<name>.json. When there is
 *     no such file, a fresh sample is drawn at random from Scryfall (varied, or older cards with --old)
 *     and saved there first. The targeted sets (List twins, near names, same-art reprints, old core
 *     sets) are made from the card database by eval-sets.mts.
 *   Without --sample: the first fixed sample in data/scan-eval/ (data/scan-eval-old/ with --old).
 *   Card pictures are downloaded once into data/scan-eval/img/.
 * --seed (default 42) sets the fake camera's noise. Each card's photo depends only on the seed and
 *   the card, not on the order or the rest of the sample, so a card from one run can be re-run alone.
 * --device tries the phone's quick path first (identifyQuick against scanner-data/art-cards.bin, as the
 *   scan page does on a steady card's first look) and counts what it settles, and gets wrong, apart.
 * --fetch only downloads the sample's pictures.
 * --out writes one JSON line per card (what was expected, what came back, where) for comparing runs.
 */
import fs from "node:fs";
import path from "node:path";
import { openDb } from "../../src/db/client";
import { artIndexIds } from "../../src/scanner/artindex";
import { DeviceCards } from "../../src/scanner/devicecards";
import { extractCard, identifyCard, identifyQuick, type RecognizerDeps } from "../../src/scanner/identify";
import { NameIndex } from "../../src/scanner/names";
import { getRecognizerDeps } from "../../src/scanner/server";
import { loadRGBA, PROFILES, rng, simulatePhoto } from "./simulate.mts";

const UA = "mtg-deck-builder/0.1 (personal collection app; scan-eval)";
const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith("--"));
const flag = (name: string) => flags.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const [profile = "normal", countArg] = argv.filter((a) => !a.startsWith("--"));
const verbose = flags.includes("--verbose");
const device = flags.includes("--device");
const oldSample = flags.includes("--old");
const sampleName = flag("sample");
const seed = Number(flag("seed") ?? 42);
const outFile = flag("out");
const LEGACY_DIR = path.join(process.cwd(), "data", oldSample ? "scan-eval-old" : "scan-eval");
const IMG_DIR = path.join(process.cwd(), "data", "scan-eval", "img");
const SAMPLES = path.join(process.cwd(), "scripts", "scanner", "samples");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Sample { tag: string; id: string; oracleId: string; name: string; set: string; cn: string; file?: string }

const BASE = "game:paper lang:en -set_type:art_series -set_type:token -set_type:memorabilia -set_type:minigame -is:oversized";
const GROUPS: [string, string, number][] = oldSample
  ? [
      ["2003 frame", "frame:2003", 70],
      ["1997 frame", "frame:1997", 45],
      ["1993 frame", "frame:1993", 35],
    ]
  : [
  ["2015 frame", "frame:2015 year<2023 -is:borderless -is:showcase -is:extendedart", 30],
  ["2023+ collector line", "frame:2015 year>=2023 -is:borderless -is:showcase -is:extendedart", 30],
  ["2003 frame", "frame:2003", 12],
  ["1997 frame", "frame:1997", 8],
  ["1993 frame", "frame:1993", 6],
  ["borderless", "is:borderless", 10],
  ["showcase", "is:showcase -is:borderless", 8],
  ["extended art", "is:extendedart", 8],
  ["double-faced", "is:transform frame:2015", 8],
];

async function scryfall(url: string): Promise<Response> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  await sleep(550); // Scryfall: 2 requests/second on the random endpoint
  return res;
}

/** A fresh random sample (no pictures yet). */
async function draw(): Promise<Sample[]> {
  const out: Sample[] = [];
  const seen = new Set<string>();
  for (const [tag, q, n] of GROUPS) {
    let got = 0;
    for (let tries = 0; got < n && tries < n * 3; tries++) {
      const res = await scryfall("https://api.scryfall.com/cards/random?q=" + encodeURIComponent(`${BASE} ${q}`));
      if (!res.ok) continue;
      const c = await res.json();
      if (!(c.image_uris?.large ?? c.card_faces?.[0]?.image_uris?.large) || seen.has(c.oracle_id)) continue;
      seen.add(c.oracle_id);
      out.push({ tag, id: c.id, oracleId: c.oracle_id, name: c.name, set: c.set, cn: c.collector_number });
      got++;
    }
    console.log(`drew ${tag}: ${got}`);
  }
  return out;
}

async function sample(): Promise<Sample[]> {
  if (sampleName) {
    const file = path.join(SAMPLES, `${sampleName}.json`);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
    const fresh = await draw();
    fs.mkdirSync(SAMPLES, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(fresh.map(({ file: _, ...s }) => s), null, 1) + "\n");
    console.log(`saved the sample as ${path.relative(process.cwd(), file)}`);
    return fresh;
  }
  // The first fixed sample (pictures kept beside it).
  const index = path.join(LEGACY_DIR, "cards.json");
  if (fs.existsSync(index)) return JSON.parse(fs.readFileSync(index, "utf8"));
  fs.mkdirSync(LEGACY_DIR, { recursive: true });
  const fresh = await draw();
  fs.writeFileSync(index, JSON.stringify(fresh, null, 1));
  return fresh;
}

/** The card's large Scryfall picture, downloaded once. */
async function picture(c: Sample): Promise<string> {
  if (c.file && fs.existsSync(c.file)) return c.file;
  const file = path.join(IMG_DIR, `${c.id}.jpg`);
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(IMG_DIR, { recursive: true });
  const res = await scryfall(`https://api.scryfall.com/cards/${c.id}`);
  if (!res.ok) throw new Error(`Scryfall has no card ${c.id} (${res.status})`);
  const card = await res.json();
  const url = card.image_uris?.large ?? card.card_faces?.[0]?.image_uris?.large;
  fs.writeFileSync(file, Buffer.from(await (await fetch(url, { headers: { "User-Agent": UA } })).arrayBuffer()));
  return file;
}

/** A number from a card id, so each card's fake photo has its own noise. */
const idHash = (id: string) => [...id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 2147483647, 7);

const all = await sample();
if (flags.includes("--fetch")) {
  // Only download the sample's pictures.
  for (const c of all) await picture(c);
  console.log(`${all.length} pictures ready`);
  process.exit(0);
}
const cards = all.slice(0, Number(countArg ?? all.length));
const db = await openDb();
const deps = await getRecognizerDeps(db);
// The phone's side, as in real-eval.mts: its own card list (and the names in it) instead of the database.
let phone: RecognizerDeps | null = null;
if (device) {
  const cards = new DeviceCards(fs.readFileSync(path.join("scanner-data", "art-cards.bin")), artIndexIds(fs.readFileSync(path.join("scanner-data", "art-index.bin"))).ids);
  const names = new NameIndex(new Set(cards.header.cards.map(([, name]) => name)));
  phone = { ...deps, lookup: cards, names, loadImage: () => Promise.reject(new Error("the phone downloads no card images")) };
}
const stats = { n: 0, card: 0, printing: 0, auto: 0, autoWrong: 0, onPhone: 0, phoneWrong: 0, phoneAsks: 0 };
const phoneWhy = new Map<string, number>();
const byTag = new Map<string, [number, number, number, number, number]>();
const misses: string[] = [];
const asks = new Map<string, number>();
const wrong: string[] = [];
const times: number[] = [];
const out = outFile ? fs.createWriteStream(outFile) : null;
for (const c of cards) {
  const r = rng((seed * 7919 + idHash(c.id)) % 2147483647);
  const frame = await simulatePhoto(await loadRGBA(await picture(c)), PROFILES[profile], r);
  const t = Date.now();
  const { card, detection } = extractCard(frame);
  const quick = phone ? await identifyQuick(card, phone, { early: true, readTitle: true }) : undefined;
  if (quick) phoneWhy.set(quick.why ?? "settled", (phoneWhy.get(quick.why ?? "settled") ?? 0) + 1);
  const res = quick?.result ? { ...quick.result, detection } : { ...(await identifyCard(card, deps)), detection };
  times.push(Date.now() - t);
  const cardOk = res.best?.printing.oracleId === c.oracleId;
  const printOk = res.best?.printing.scryfallId === c.id;
  const auto = res.status === "matched";
  stats.n++;
  stats.card += +cardOk;
  stats.printing += +printOk;
  if (auto) {
    stats.auto++;
    if (!printOk) stats.autoWrong++;
  }
  if (quick?.result && auto) {
    stats.onPhone++;
    if (!printOk) stats.phoneWrong++;
  } else if (quick?.result) stats.phoneAsks++;
  const t5 = byTag.get(c.tag) ?? [0, 0, 0, 0, 0];
  byTag.set(c.tag, [t5[0] + 1, t5[1] + +cardOk, t5[2] + +printOk, t5[3] + +auto, t5[4] + +(auto && !printOk)]);
  const got = res.best ? `${res.best.printing.name} [${res.best.printing.set} ${res.best.printing.collectorNumber}]` : "nothing";
  const where = quick?.result ? "phone" : "server";
  if (res.ask) asks.set(res.ask, (asks.get(res.ask) ?? 0) + 1);
  out?.write(
    JSON.stringify({ id: c.id, tag: c.tag, name: c.name, set: c.set, cn: c.cn, status: res.status, where, why: quick?.why, got: res.best?.printing.scryfallId, gotSet: res.best?.printing.set, gotCn: res.best?.printing.collectorNumber, ask: res.ask, ms: times.at(-1) }) + "\n",
  );
  const detail = `      name ${JSON.stringify(res.read.nameText.slice(0, 50))} col ${JSON.stringify(res.read.collectorText.replace(/\n/g, " / ").slice(0, 70))} (c) ${JSON.stringify((res.read.copyrightText ?? "").slice(0, 70))} art ${res.art ? `${res.art.sure ? "SURE" : "unsure"} ${res.art.similarity} +${res.art.margin} ${res.art.name}` : "-"}`;
  if (!printOk) {
    misses.push(`  ${c.name} [${c.set} ${c.cn}] -> ${res.status}${quick?.result ? " ON THE PHONE" : ""}${res.ask ? ` (asks: ${res.ask})` : ""}: ${got}`);
    if (verbose) misses.push(detail);
  }
  if (auto && !printOk) wrong.push(`  ${c.tag}: ${c.name} [${c.set} ${c.cn}] added as ${got} on the ${where}\n${detail}`);
}
out?.end();
const pct = (k: number) => `${((100 * k) / stats.n).toFixed(1)}%`;
times.sort((a, b) => a - b);
console.log(`\n${sampleName ?? (oldSample ? "old" : "first")} sample, profile ${profile}, seed ${seed}, ${stats.n} cards, median ${times[Math.floor(times.length / 2)]} ms/scan`);
console.log(`right card:     ${stats.card} (${pct(stats.card)})`);
console.log(`exact printing: ${stats.printing} (${pct(stats.printing)})`);
console.log(`auto-added:     ${stats.auto} (${pct(stats.auto)}), of which wrong printing: ${stats.autoWrong}`);
if (device) console.log(`on the phone:   ${stats.onPhone} (${pct(stats.onPhone)}) added, of which wrong printing: ${stats.phoneWrong}; ${stats.phoneAsks} asked there | ${[...phoneWhy].map(([k, v]) => `${k} ${v}`).join(", ")}`);
if (asks.size) console.log(`asked which printing because a twin looks the same: ${[...asks].map(([k, v]) => `${k} ${v}`).join(", ")}`);
for (const [tag, [n, a, b, au, w]] of byTag) console.log(`  ${tag.padEnd(22)} ${a}/${n} card, ${b}/${n} printing, ${au} added${w ? `, ${w} WRONG` : ""}`);
if (wrong.length) console.log("\nWRONG automatic adds:\n" + wrong.join("\n"));
if (misses.length) console.log("\nmisses:\n" + misses.join("\n"));
process.exit(0);
