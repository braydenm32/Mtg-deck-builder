/**
 * Builds the phone's card list (scanner-data/art-cards.bin, see src/scanner/devicecards.ts): what
 * each row of the picture index is, from the local card database.
 *
 *   npm run scan:cards
 *
 * Run it after `npm run scan:index` (which runs it itself): the two files only work as a pair.
 */
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { artIndexIds } from "../../src/scanner/artindex";
import { DeviceCards, encodeDeviceCards, type DeviceCardRow } from "../../src/scanner/devicecards";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const DB_URL = args.db ?? "file:data/mtg.db";
const INDEX = args.index ?? path.join("scanner-data", "art-index.bin");
const OUT = args.out ?? path.join("scanner-data", "art-cards.bin");

const { header, ids } = artIndexIds(fs.readFileSync(INDEX));
const hex = (row: number) => {
  const h = Buffer.from(ids.subarray(row * 16, row * 16 + 16)).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

const db = createClient({ url: DB_URL });
const res = await db.execute(
  "select p.id, p.oracle_id, c.name as card_name, p.name, p.set_code, p.set_name, p.collector_number, p.lang, p.rarity, p.finishes, p.released_at, p.variant_rank, p.set_type, p.illustration_id from printings p join cards c on c.oracle_id = p.oracle_id",
);
// How many printings (in any language, with a picture or not) share each artwork: one alone means a
// clear picture match names the edition (identify.ts, the old-frame quick path). Unknown art never counts.
const artCount = new Map<string, number>();
for (const r of (await db.execute("select illustration_id from printings where illustration_id is not null")).rows) {
  const art = String(r.illustration_id);
  artCount.set(art, (artCount.get(art) ?? 0) + 1);
}
const byId = new Map<string, DeviceCardRow>();
for (const r of res.rows) {
  byId.set(String(r.id), {
    oracleId: String(r.oracle_id),
    cardName: String(r.card_name),
    name: String(r.name),
    set: String(r.set_code),
    setName: String(r.set_name),
    collectorNumber: String(r.collector_number),
    lang: String(r.lang),
    rarity: String(r.rarity),
    finishes: JSON.parse(String(r.finishes)) as string[],
    releasedAt: r.released_at ? String(r.released_at) : null,
    variantRank: Number(r.variant_rank),
    promo: r.set_type === "promo",
    uniqueArt: r.illustration_id != null && artCount.get(String(r.illustration_id)) === 1,
  });
}
let unknown = 0;
const rows = Array.from({ length: header.count }, (_, i) => {
  const row = byId.get(hex(i)) ?? null;
  if (!row) unknown++;
  return row;
});
// Stamped with the index's time, not today's, so an unchanged card list comes out byte for byte the
// same (the weekly job commits only what changed, and phones fetch only files that changed).
const bytes = encodeDeviceCards(rows, header.builtAt, header.builtAt);
fs.writeFileSync(OUT, bytes);
// Read it back as the phone would.
const check = new DeviceCards(bytes, ids);
console.log(
  `${OUT}: ${check.size} rows for the index built ${header.builtAt}, ${check.header.cards.length} cards, ${check.header.sets.length} sets, ${(bytes.length / 1e6).toFixed(1)} MB` +
    (unknown ? ` (${unknown} rows the card database no longer has)` : ""),
);
process.exit(0);
