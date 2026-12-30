/**
 * Smoke test, run by CI after the build: opens every page in the menu (PAGES in src/lib/nav.ts) and
 * calls the GET API routes against the production server, and fails on anything but a clean 200.
 *
 *   npm run build && npm run smoke            (or: npx tsx scripts/smoke-pages.mts [--port 3999] [--keep])
 *
 * 1. Seeds a scratch database from the test fixtures (about 240 real cards from tests/fixtures; no
 *    download): a collection in boxes and binders from an import (with one row it couldn't match),
 *    three decks (one being built, so it holds copies), a package, a saved game, a share link, a
 *    want, a price alert, a vibe, a custom card and a day of prices.
 * 2. Starts `next start` with EDHREC and Commander Spellbook off and every outside network call
 *    refused (scripts/smoke/no-network.mjs), so the result never depends on another site.
 * 3. Requests each page (each deck page for every deck) and each GET route below, and fails on a
 *    status other than 200, Next's error page, or an error inside the page (a `data-dgst` marker,
 *    which is how a server error inside a streamed page shows up in the HTML).
 *
 * A new page with a [param] needs a line in PARAMS; a new GET route needs a line in API_GETS or in
 * API_SKIPPED with a reason. The test fails and says so when either is missing.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { eq, sql } from "drizzle-orm";
import { openDb } from "@/db/client";
import { collectionItems, vibes } from "@/db/schema";
import { syncCards } from "@/lib/cards/sync";
import { createCustomCard } from "@/lib/cards/custom";
import { importCollection } from "@/lib/collection/import";
import { addWant } from "@/lib/collection/wants";
import { logGame } from "@/lib/deck/games";
import { createPackage } from "@/lib/deck/packages";
import { setDeckShared } from "@/lib/deck/share";
import { createDeck, rebuildDeck, setDeckStatus } from "@/lib/deck/store";
import { hrefFor, PAGES } from "@/lib/nav";
import { createAlert } from "@/lib/prices/alerts";
import { recordValue } from "@/lib/prices/daily";
import { encodeEmbedding } from "@/lib/vibes/store";

const root = process.cwd();
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const keep = process.argv.includes("--keep");
const t0 = Date.now();
const secs = (from = t0) => `${((Date.now() - from) / 1000).toFixed(1)}s`;

if (!fs.existsSync(path.join(root, ".next", "BUILD_ID"))) {
  console.error("smoke: no production build. Run `npm run build` first.");
  process.exit(1);
}

// No outside calls while seeding either (decks build from owned cards only).
process.env.EDHREC_ENABLED = "false";
process.env.SPELLBOOK_ENABLED = "false";

/* ------------------------------------------------------------------------------------------------
 * What to put in each page's [param], from the seeded ids. Every route in PAGES with a dynamic
 * segment must be here (pages inside one deck, /decks/[id]/..., are opened for every seeded deck).
 * ---------------------------------------------------------------------------------------------- */
type Seeded = {
  decks: { id: number; status: string }[];
  batch: number;
  oracleId: string;
  setCode: string;
  token: string;
  pkg: number;
  vibe: number;
};
const PARAMS: Record<string, (s: Seeded) => Record<string, string>[]> = {
  "/import/[id]": (s) => [{ id: String(s.batch) }],
  "/collection/[oracleId]": (s) => [{ oracleId: s.oracleId }],
  "/collection/sets/[code]": (s) => [{ code: s.setCode }],
  "/s/[token]": (s) => [{ token: s.token }],
  "/decks/packages/[id]": (s) => [{ id: String(s.pkg) }],
  "/decks/vibes/[id]": (s) => [{ id: String(s.vibe) }],
};
const deckParams = (s: Seeded) => s.decks.map((d) => ({ id: String(d.id) }));

/** A few pages again with the query strings people use most. */
const EXTRA_PAGES = (s: Seeded) => [
  "/collection?q=t:creature",
  "/collection?q=sol",
  "/decks/commanders?theme=tokens",
  `/decks/compare?a=${s.decks[0].id}&b=${s.decks[1].id}`,
  // A binder as pages, the favourites search, and a month's and a year's recap.
  "/collection/places/pages?loc=Trade%20binder",
  "/collection/places/pages?loc=Trade%20binder&sort=set",
  "/collection?q=is:favourite",
  "/collection/recap?p=2026-12",
  "/collection/recap?p=2026",
  // A friend's page, one nobody has, and a further round of Name the card.
  "/decks/friends?who=Sam",
  "/decks/friends?who=Nobody",
  "/collection/guess?n=3",
];

/* ------------------------------------------------------------------------------------------------
 * GET API routes. Every route.ts that exports GET must be in API_GETS (called, must answer 200) or
 * API_SKIPPED (with the reason it isn't called here).
 * ---------------------------------------------------------------------------------------------- */
const API_GETS: Record<string, (s: Seeded) => string[]> = {
  "/api/aesthetic/artists": () => ["/api/aesthetic/artists"],
  "/api/aesthetic/tags": () => ["/api/aesthetic/tags", "/api/aesthetic/tags?q=dragon"],
  "/api/alerts": () => ["/api/alerts"],
  "/api/alerts/quote": (s) => [`/api/alerts/quote?oracleId=${s.oracleId}`],
  "/api/backup": () => ["/api/backup"],
  "/api/cards/[oracleId]/printings": (s) => [`/api/cards/${s.oracleId}/printings`],
  "/api/cards/[oracleId]/tags": (s) => [`/api/cards/${s.oracleId}/tags`],
  "/api/cards/custom": () => ["/api/cards/custom"],
  "/api/cards/lookup": () => ["/api/cards/lookup?name=Sol%20Ring"],
  "/api/cards/names": () => ["/api/cards/names"],
  "/api/cards/otag": () => ["/api/cards/otag?tag=removal&identity=BG"],
  "/api/cards/search": () => ["/api/cards/search?q=sol", "/api/cards/search?q=kor&commander=1&prices=1"],
  "/api/cards/sync": () => ["/api/cards/sync"],
  "/api/collection/export": () => ["/api/collection/export"],
  "/api/collection/owned": () => ["/api/collection/owned"],
  "/api/collection/sets": () => ["/api/collection/sets"],
  "/api/collection/trade": (s) => [`/api/collection/trade?cards=${s.oracleId}`],
  "/api/commanders/random": () => ["/api/commanders/random"],
  "/api/commanders/suggest": () => ["/api/commanders/suggest?theme=tokens"],
  "/api/decks": () => ["/api/decks", "/api/decks?names=1"],
  "/api/decks/[id]": (s) => s.decks.map((d) => `/api/decks/${d.id}`),
  "/api/decks/[id]/export": (s) => [`/api/decks/${s.decks[0].id}/export`],
  "/api/decks/[id]/manabase": (s) => [`/api/decks/${s.decks[0].id}/manabase`],
  "/api/decks/[id]/snapshot": (s) => s.decks.map((d) => `/api/decks/${d.id}/snapshot`),
  "/api/decks/[id]/swaps": (s) => [`/api/decks/${s.decks[0].id}/swaps`],
  "/api/decks/[id]/stand-ins": (s) => [`/api/decks/${s.decks[0].id}/stand-ins`],
  "/api/decks/[id]/synergy": (s) => [`/api/decks/${s.decks[0].id}/synergy`],
  "/api/decks/[id]/tokens": (s) => [`/api/decks/${s.decks[0].id}/tokens`],
  "/api/decks/shared": () => ["/api/decks/shared"],
  "/api/decks/themes": (s) => ["/api/decks/themes", `/api/decks/themes?commander=${s.oracleId}`],
  "/api/decks/partners": (s) => [`/api/decks/partners?commander=${s.oracleId}`, `/api/decks/partners?commander=${s.oracleId}&q=a`],
  "/api/menu": (s) => ["/api/menu?path=/collection", "/api/menu?path=/decks/play", `/api/menu?path=/decks/${s.decks[0].id}/cards`],
  "/api/import/[id]": (s) => [`/api/import/${s.batch}`],
  "/api/import/[id]/undo": (s) => [`/api/import/${s.batch}/undo`],
  "/api/offline/version": () => ["/api/offline/version"],
  "/api/push": () => ["/api/push"],
  "/api/recap/picture": () => ["/api/recap/picture?p=2026-12", "/api/recap/picture?p=2026"],
  "/api/push/notice": () => ["/api/push/notice"],
  "/api/scan/owned": (s) => [`/api/scan/owned?oracleId=${s.oracleId}`],
  "/api/search": () => ["/api/search?q=sol"],
  "/api/settings": () => ["/api/settings"],
  "/api/vibes": () => ["/api/vibes"],
  "/api/wants": () => ["/api/wants"],
};
const API_SKIPPED: Record<string, string> = {
  "/api/cron/backup": "the nightly backup download (answers only the CRON_SECRET, which isn't set here; tests/backup.test.ts covers it)",
  "/api/cron/cards": "a scheduled job (needs CRON_SECRET; downloads card data)",
  "/api/cron/prices": "a scheduled job (needs CRON_SECRET; downloads prices)",
  "/api/precons": "asks MTGJSON for the precon list (outside network)",
  "/api/cards/[oracleId]/rulings": "asks Scryfall for rulings the first time (outside network)",
  "/api/decks/[id]/average": "the EDHREC average deck (EDHREC is off here)",
  "/api/scan": "loads the scanner's OCR engine and picture index (slow, tested by the scanner tests)",
  "/api/cards/details/[shard]": "needs a shard name the phone gets from /api/cards/names",
  "/api/vibes/[id]/art": "scores every artwork with CLIP (slow; the vibe page covers the same data)",
};

/* ------------------------------------------------------------------------------------------------ */

function routeOf(file: string): string {
  const rel = path.relative(path.join(root, "src", "app"), path.dirname(file)).split(path.sep);
  return "/" + rel.filter((s) => !/^\(.*\)$/.test(s)).join("/");
}
function listGetRoutes(): string[] {
  const out: string[] = [];
  (function walk(d: string) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name === "route.ts" && /export\s+(async\s+)?(function|const)\s+GET\b/.test(fs.readFileSync(p, "utf8"))) out.push(routeOf(p));
    }
  })(path.join(root, "src", "app", "api"));
  return out.sort();
}

/** Problems with the lists above, before spending time on seeding. */
function coverageProblems(): string[] {
  const out: string[] = [];
  for (const p of PAGES) {
    if (!p.route.includes("[") || p.route.startsWith("/decks/[id]") || PARAMS[p.route]) continue;
    out.push(`PAGES has ${p.route}, but scripts/smoke-pages.mts doesn't know what to put in its [params]: add it to PARAMS there (and seed what it needs).`);
  }
  const gets = listGetRoutes();
  for (const r of gets) {
    if (!API_GETS[r] && !API_SKIPPED[r]) out.push(`${r} answers GET, but scripts/smoke-pages.mts doesn't call it: add it to API_GETS there (or to API_SKIPPED with the reason).`);
  }
  for (const r of [...Object.keys(API_GETS), ...Object.keys(API_SKIPPED)]) {
    if (!gets.includes(r)) out.push(`scripts/smoke-pages.mts lists ${r}, which no longer answers GET: take it out.`);
  }
  return out;
}

async function seed(file: string): Promise<Seeded> {
  const db = await openDb(`file:${file}`);
  // About 240 real cards: the scanner/collection fixture plus the deck-logic fixture, as one bulk file.
  const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(root, "tests", "fixtures", name), "utf8")) as { id: string }[];
  const byId = new Map([...fixture("scryfall-cards.json"), ...fixture("deck-cards.json")].map((c) => [c.id, c]));
  const bulk = path.join(path.dirname(file), "cards.json");
  fs.writeFileSync(bulk, JSON.stringify([...byId.values()]));
  await syncCards(db, { files: { oracle_cards: bulk, default_cards: bulk } });

  // A collection, as a Mythic Tools export: two copies of every third card, in three places, plus one
  // row that matches no card (for the import review page).
  const printed = (await db.$client.execute("SELECT name, set_code, collector_number FROM printings ORDER BY name")).rows;
  const places = [
    ["box", "Bulk box"],
    ["binder", "Trade binder"],
    ["deck", "Deck box"],
  ];
  const q = (s: unknown) => `"${String(s).replace(/"/g, '""')}"`;
  const csv = [
    "Card Name,Set Code,Set Name,Collector Number,Rarity,Language,Quantity,Condition,Finish,Altered,Signed,Misprint,Price (USD),Price (EUR),Price (USD Foil),Price (EUR Foil),Price (USD Etched),Price (EUR Etched),Scryfall ID,Container Type,Container Name",
    // Every seventh card left out, for the want list and the missing cards of a deck.
    ...printed.filter((_, i) => i % 7 !== 6).map((r, i) => {
      const [type, name] = places[i % places.length];
      return [q(r.name), r.set_code, "", r.collector_number, "", "en", i % 3 === 0 ? 2 : 1, "NM", "nonfoil", "false", "false", "false", "", "", "", "", "", "", "", type, q(name)].join(",");
    }),
    `${q("Not A Real Card Name")},zzz,,1,,en,1,NM,nonfoil,false,false,false,,,,,,,,box,${q("Bulk box")}`,
  ].join("\n");
  const imported = await importCollection(db, { text: csv, filename: "smoke.csv", source: "mythic-tools", online: false });
  if (!imported.matched || !imported.unmatched) throw new Error(`seed: import matched ${imported.matched}, unmatched ${imported.unmatched}`);

  // Three decks from commanders in the collection: one being built (holds copies), one built, one idea.
  const commanders = (
    await db.$client.execute(
      "SELECT DISTINCT c.oracle_id FROM cards c JOIN collection_items i ON i.oracle_id = c.oracle_id WHERE c.can_be_commander = 1 AND c.legal_commander = 'legal' ORDER BY c.name LIMIT 3",
    )
  ).rows.map((r) => String(r.oracle_id));
  if (commanders.length < 3) throw new Error(`seed: only ${commanders.length} commanders in the fixture`);
  const decks: Seeded["decks"] = [];
  for (const [i, commanderOracleId] of commanders.entries()) {
    const status = (["building", "built", "idea"] as const)[i];
    const settings = i === 1 ? { aesthetic: { looks: ["fullart", "borderless"], strength: "prefer" as const } } : undefined;
    const d = await createDeck(db, { commanderOracleId, theme: i === 0 ? "tokens" : null, status: "building", settings });
    await rebuildDeck(db, d.id);
    if (status !== "building") await setDeckStatus(db, d.id, status);
    decks.push({ id: d.id, status });
  }
  const held = Number((await db.$client.execute("SELECT count(*) AS n FROM deck_cards WHERE collection_item_id IS NOT NULL")).rows[0].n);
  if (!held) throw new Error("seed: no deck holds a copy");

  const [{ oracleId }] = await db.select({ oracleId: collectionItems.oracleId }).from(collectionItems).where(eq(collectionItems.location, "Trade binder")).limit(1);
  // One card on the favourites shelf.
  await db.update(collectionItems).set({ tags: ["favourite"] }).where(eq(collectionItems.oracleId, oracleId));
  const setCode = String((await db.$client.execute({ sql: "SELECT set_code FROM printings WHERE oracle_id = ?", args: [oracleId] })).rows[0].set_code);
  const token = await setDeckShared(db, decks[0].id, true);
  if (!token) throw new Error("seed: no share link");
  const ids = (await db.$client.execute("SELECT oracle_id FROM cards ORDER BY name LIMIT 6")).rows.map((r) => String(r.oracle_id));
  const pkg = await createPackage(db, { name: "Ramp package", notes: "Smoke test", oracleIds: ids });
  // One game as the life counter logs it: a seat, the people and commanders across the table and how it ended.
  await logGame(db, decks[0].id, {
    playedAt: "2026-12-01",
    result: "win",
    players: 4,
    turns: 9,
    notes: "",
    pod: {
      seat: 1,
      opponents: ["Krenko, Mob Boss", "Meren of Clan Nel Toth", ""],
      who: ["Sam", "", "Alex"],
      end: {
        players: [
          { name: "You", life: 22 },
          { name: "Sam", life: 0, out: 7, why: "life", commander: "Krenko, Mob Boss" },
          { name: "Player 3", life: 19, out: 9, why: "commander", commander: "Meren of Clan Nel Toth" },
          { name: "Player 4", life: -4, out: 8, why: "life" },
        ],
        damage: [[2, 0, 21]],
      },
    },
  });
  await logGame(db, decks[0].id, { playedAt: "2026-12-02", result: "loss", players: 4, turns: null, notes: "Close one" });
  const unowned = String((await db.$client.execute("SELECT oracle_id FROM cards WHERE oracle_id NOT IN (SELECT oracle_id FROM collection_items) ORDER BY name LIMIT 1")).rows[0].oracle_id);
  await addWant(db, unowned, 1);
  const priced = (await db.$client.execute("SELECT oracle_id, price_usd FROM cards WHERE price_usd > 1 ORDER BY name LIMIT 1")).rows[0];
  const alert = await createAlert(db, { oracleId: String(priced.oracle_id), finish: "nonfoil", direction: "below", usd: Number(priced.price_usd) / 2 });
  if ("error" in alert) throw new Error(`seed: alert: ${alert.error}`);
  const custom = await createCustomCard(db, { name: "Smoke Test Dragon", manaCost: "{3}{R}{R}", typeLine: "Creature — Dragon", oracleText: "Flying" });
  if ("error" in custom) throw new Error(`seed: custom card: ${custom.error}`);
  // A vibe with a fixed embedding (making one from words loads CLIP, which this test doesn't need).
  const e = new Float32Array(512).fill(1 / Math.sqrt(512));
  const [vibe] = await db
    .insert(vibes)
    .values({ name: "cozy", phrase: "cozy", embedding: encodeEmbedding(e), createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" })
    .returning();
  await recordValue(db);
  await db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
  db.$client.close();
  return { decks, batch: imported.batchId, oracleId, setCode, token, pkg: pkg.id, vibe: vibe.id };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

type Check = { url: string; status: number; ms: number; problem?: string };

async function main() {
  const problems = coverageProblems();
  if (problems.length) {
    console.error(`smoke: the test doesn't cover everything:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-pages-"));
  const file = path.join(dir, "smoke.db");
  const seeded = await seed(file);
  console.log(`smoke: seeded in ${secs()} (decks ${seeded.decks.map((d) => `${d.id} ${d.status}`).join(", ")})`);

  const port = Number(arg("port")) || (await freePort());
  const env: Record<string, string | undefined> = {
    ...process.env,
    DATABASE_URL: `file:${file}`,
    EDHREC_ENABLED: "false",
    SPELLBOOK_ENABLED: "false",
    APP_PASSWORD: "",
    // The exchange rate, so the Settings page has one without asking the internet.
    AUD_PER_USD: "1.55",
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(path.join(root, "scripts", "smoke", "no-network.mjs")).href}`.trim(),
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const k of Object.keys(env)) if (k.startsWith("VERCEL") || k === "TURSO_DATABASE_URL" || k === "TURSO_AUTH_TOKEN") delete env[k];
  const started = Date.now();
  // Its own process group, so stopping it stops everything it started.
  const server = spawn(path.join(root, "node_modules", ".bin", "next"), ["start", "-p", String(port), "-H", "127.0.0.1"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  server.stdout.on("data", (b: Buffer) => (log += b.toString()));
  server.stderr.on("data", (b: Buffer) => (log += b.toString()));
  const stop = () => {
    try {
      process.kill(-server.pid!, "SIGKILL");
    } catch {
      server.kill("SIGKILL");
    }
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    else console.log(`smoke: kept ${file}`);
  };
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try {
        await fetch(`${base}/manifest.webmanifest`);
        break;
      } catch {
        if (i > 300 || server.exitCode !== null) throw new Error(`smoke: the server didn't start:\n${log}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    console.log(`smoke: server up in ${secs(started)}`);

    const pages: string[] = [];
    for (const p of PAGES) {
      const fills = !p.route.includes("[") ? [{}] : p.route.startsWith("/decks/[id]") ? deckParams(seeded) : PARAMS[p.route](seeded);
      for (const f of fills) pages.push(hrefFor(p.route, f));
    }
    pages.push(...EXTRA_PAGES(seeded));
    const apis = Object.values(API_GETS).flatMap((f) => f(seeded));

    const check = async (url: string, kind: "page" | "api"): Promise<Check> => {
      const t = Date.now();
      let res: Response;
      try {
        res = await fetch(base + url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
      } catch (e) {
        return { url, status: 0, ms: Date.now() - t, problem: `no answer (${e instanceof Error ? e.message : e})` };
      }
      const body = await res.text();
      const ms = Date.now() - t;
      if (res.status !== 200) return { url, status: res.status, ms, problem: `HTTP ${res.status}${res.headers.get("location") ? ` to ${res.headers.get("location")}` : ""}` };
      if (kind === "page") {
        if (body.includes('id="__next_error__"')) return { url, status: res.status, ms, problem: "Next's error page" };
        // Once a page has started streaming (it has a loading.tsx) its status is already 200, so a
        // server error, notFound() or redirect() only shows inside the HTML.
        const fallback = /NEXT_HTTP_ERROR_FALLBACK;(\d+)|NEXT_REDIRECT/.exec(body);
        if (fallback) return { url, status: res.status, ms, problem: fallback[1] ? `the page answered ${fallback[1]} (not found) inside a 200` : "the page redirected while streaming" };
        // A server error: in a part that streamed in ($RX: React shows the error instead), in the page's
        // data (an "E" row), or in a part drawn before streaming (data-dgst).
        const digest = /\$RX\("[^"]*","([^"]*)"/.exec(body) ?? /\d+:E\{\\"digest\\":\\"([^\\"]*)/.exec(body) ?? /data-dgst="([^"]*)"/.exec(body);
        if (digest) return { url, status: res.status, ms, problem: `a server error inside the page (digest ${digest[1]}; the server log below has it)` };
        if (!/<html/i.test(body)) return { url, status: res.status, ms, problem: "not an HTML page" };
      }
      return { url, status: res.status, ms };
    };

    // The first request opens the database (and runs nothing else), so it goes alone.
    const results: Check[] = [await check(pages[0], "page")];
    const queue: [string, "page" | "api"][] = [...pages.slice(1).map((u) => [u, "page"] as [string, "page"]), ...apis.map((u) => [u, "api"] as [string, "api"])];
    const workers = Array.from({ length: 3 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) results.push(await check(...job));
    });
    await Promise.all(workers);

    // Next logs every uncaught server error with "⨯", including ones no response shows.
    const serverErrors = log.split("\n").filter((l) => l.includes("⨯"));
    if (serverErrors.length) results.push({ url: "(server log)", status: 0, ms: 0, problem: `${serverErrors.length} server error(s) logged` });
    const failed = results.filter((r) => r.problem);
    const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5);
    const blocked = [...new Set([...log.matchAll(/\[smoke:no-network\] (\S+)/g)].map((m) => m[1]))];
    console.log(`smoke: ${pages.length} pages and ${apis.length} API calls in ${secs(started)} after start; slowest: ${slowest.map((r) => `${r.url} ${r.ms} ms`).join(", ")}`);
    if (blocked.length) console.log(`smoke: outside calls refused (fine when the page still worked): ${blocked.join(", ")}`);
    if (failed.length) {
      console.error(`\nsmoke: ${failed.length} failed:`);
      for (const r of failed) console.error(`  ${r.url}: ${r.problem}`);
      const errors = log.split("\n").filter((l) => /⨯|Error|error/.test(l) && !l.includes("[smoke:no-network]") && !l.includes("allows no outside network"));
      if (errors.length) console.error(`\nServer log (errors):\n${errors.slice(0, 60).join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log(`smoke: all ${results.length} passed in ${secs()}`);
    }
  } finally {
    stop();
  }
}

await main();
