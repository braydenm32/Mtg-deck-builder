/**
 * Writes the scanner's targeted test sets from the local card database, for scan-eval.mts --sample=<name>:
 *
 *   promo-twins  Promo pack and prerelease copies with the same art (a stamp on the art differs)
 *                and the printings they copy: both sides of 12 pairs.
 *   twins        The List copies and the printings they copy (same picture, same collector line,
 *                only a small mark differs): both sides of 20 pairs.
 *   near-names   Cards in the same set whose names differ by a few letters, a few numbers apart
 *                ("Implement of Combustion" 155 and "Implement of Improvement" 158): both sides of 15 pairs.
 *   same-art     Reprints with the same art and the same modern collector line layout in different
 *                sets (Modern Masters 2015 and Double Masters): one printing of each of 30.
 *   mixed-frame  The same art in a modern frame and an older one (Conspiracy and Lorwyn): 20.
 *   old-core     The same art in sets from before card numbers (Fourth and Fifth Edition): 30.
 *
 *   npx tsx scripts/scanner/eval-sets.mts [--force]
 *
 * The lists are kept in scripts/scanner/samples/ so later runs compare like with like; --force
 * writes them again (from a newer card database the picks can differ).
 */
import fs from "node:fs";
import path from "node:path";
import { openDb } from "../../src/db/client";
import { editDistance } from "../../src/scanner/collector";

const DIR = path.join(process.cwd(), "scripts", "scanner", "samples");
const force = process.argv.includes("--force");
const db = await openDb();
const rows = async (q: string) => (await db.$client.execute(q)).rows as unknown as Record<string, string>[];

interface Sample { tag: string; id: string; oracleId: string; name: string; set: string; cn: string }
const as = (tag: string) => (r: Record<string, string>): Sample => ({ tag, id: r.id, oracleId: r.oracle_id, name: r.name, set: r.set_code, cn: r.collector_number });
/** A fixed shuffle: by a hash of the id, so the picks are spread over the database but always the same. */
const mix = <T extends { id: string }>(list: T[]) => [...list].sort((a, b) => h(a.id) - h(b.id));
const h = (s: string) => [...s].reduce((x, c) => (Math.imul(x, 33) + c.charCodeAt(0)) >>> 0, 5381);
const MODERN = "2014-07-18";
const PAPER = "p.lang = 'en' and p.image_normal is not null and p.set_type not in ('token','memorabilia','art_series','minigame')";

function write(name: string, list: Sample[]) {
  const file = path.join(DIR, `${name}.json`);
  if (fs.existsSync(file) && !force) return console.log(`${name}: kept (${JSON.parse(fs.readFileSync(file, "utf8")).length} cards)`);
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 1) + "\n");
  console.log(`${name}: ${list.length} cards`);
}

// The List: "ori-60" copies ori 60.
{
  const pairs = await rows(`
    select l.id l_id, o.id, o.oracle_id, o.name, o.set_code, o.collector_number, o.released_at, l.collector_number l_cn
    from printings l join printings o on o.oracle_id = l.oracle_id and o.illustration_id = l.illustration_id
      and lower(l.collector_number) = lower(o.set_code) || '-' || o.collector_number
    where l.set_code = 'plst' and l.lang = 'en' and o.lang = 'en' and l.image_normal is not null and o.image_normal is not null`);
  const modern = mix(pairs.filter((p) => p.released_at >= MODERN)).slice(0, 12);
  const older = mix(pairs.filter((p) => p.released_at < MODERN)).slice(0, 8);
  const list: Sample[] = [];
  for (const p of [...modern, ...older]) {
    list.push(as(p.released_at >= MODERN ? "original, modern" : "original, older")(p));
    list.push({ ...as(p.released_at >= MODERN ? "List copy, modern" : "List copy, older")(p), id: p.l_id, set: "plst", cn: p.l_cn });
  }
  write("twins", list);
}

// Promo copies stamped on the art (promo pack "p", prerelease "s"): same picture and line but for the stamp.
{
  const pairs = await rows(`
    select q.id q_id, q.collector_number q_cn, q.set_code q_set, o.id, o.oracle_id, o.name, o.set_code, o.collector_number
    from printings q join printings o on o.oracle_id = q.oracle_id and o.illustration_id = q.illustration_id and q.set_code = 'p' || o.set_code
    where q.lang = 'en' and o.lang = 'en' and q.image_normal is not null and o.image_normal is not null and o.variant_rank = 0`);
  const list: Sample[] = [];
  const seen = new Set<string>();
  for (const p of mix(pairs).filter((p) => !seen.has(p.id) && !!seen.add(p.id)).slice(0, 12)) {
    list.push(as("original")(p));
    list.push({ ...as("stamped promo")(p), id: p.q_id, set: p.q_set, cn: p.q_cn });
  }
  write("promo-twins", list);
}

// Names a few letters apart in the same set, a few numbers apart.
{
  const all = await rows(`select p.id, p.oracle_id, p.name, p.set_code, p.collector_number from printings p
    where ${PAPER} and p.variant_rank = 0 and p.set_code != 'plst' and p.collector_number glob '[0-9]*' and p.collector_number not glob '*[^0-9]*'`);
  const bySet = new Map<string, typeof all>();
  for (const r of all) bySet.set(r.set_code, [...(bySet.get(r.set_code) ?? []), r]);
  const pairs: [Record<string, string>, Record<string, string>][] = [];
  for (const list of bySet.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [a, b] = [list[i], list[j]];
        if (a.oracle_id === b.oracle_id || Math.abs(Number(a.collector_number) - Number(b.collector_number)) > 6) continue;
        const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
        // Same start, a short difference: "Implement of Combustion" / "Implement of Improvement".
        const shared = x.split(" ").slice(0, -1).join(" ");
        const close = editDistance(x, y) <= Math.max(3, Math.floor(Math.min(x.length, y.length) / 3)) && shared.length >= 4 && y.startsWith(shared);
        if (close) pairs.push([a, b]);
      }
    }
  }
  // Each card once.
  const used = new Set<string>();
  const picked = mix(pairs.map(([a, b]) => ({ id: a.id + b.id, a, b })))
    .filter(({ a, b }) => !used.has(a.id) && !used.has(b.id) && !!used.add(a.id).add(b.id))
    .slice(0, 15);
  write("near-names", picked.flatMap(({ a, b }) => [as("near name")(a), as("near name")(b)]));
}

// Same art, same collector line layout, different sets.
{
  const groups = await rows(`select p.illustration_id ill, group_concat(p.id) ids from printings p
    where ${PAPER} and p.set_code != 'plst' and p.variant_rank = 0 and p.released_at >= '${MODERN}' and p.illustration_id is not null
    group by p.illustration_id having count(distinct p.set_code) >= 2`);
  const ids = mix(groups.map((g) => ({ id: g.ill, ids: g.ids.split(",") }))).slice(0, 30).map((g) => mix(g.ids.map((id) => ({ id })))[0].id);
  const picked = await rows(`select id, oracle_id, name, set_code, collector_number from printings where id in (${ids.map((i) => `'${i}'`).join(",")})`);
  write("same-art", mix(picked).map(as("same art, modern line")));
}

// The same art in a modern frame and in an older one.
{
  const groups = await rows(`select p.illustration_id ill, group_concat(p.id) ids from printings p
    where ${PAPER} and p.set_code != 'plst' and p.variant_rank = 0 and p.illustration_id is not null
    group by p.illustration_id having min(p.released_at) < '${MODERN}' and max(p.released_at) >= '${MODERN}'`);
  const ids = mix(groups.map((g) => ({ id: g.ill, ids: g.ids.split(",") }))).slice(0, 20).map((g) => mix(g.ids.map((id) => ({ id })))[0].id);
  const picked = await rows(`select id, oracle_id, name, set_code, collector_number, released_at from printings where id in (${ids.map((i) => `'${i}'`).join(",")})`);
  write("mixed-frame", mix(picked).map((r) => as(r.released_at >= MODERN ? "modern side" : "older side")(r)));
}

// The same art in sets from before card numbers (Exodus, June 1998).
{
  const groups = await rows(`select p.illustration_id ill, group_concat(p.id) ids from printings p
    where ${PAPER} and p.variant_rank = 0 and p.released_at < '1998-06-15' and p.illustration_id is not null
    group by p.illustration_id having count(distinct p.set_code) >= 2`);
  const ids = mix(groups.map((g) => ({ id: g.ill, ids: g.ids.split(",") }))).slice(0, 30).map((g) => mix(g.ids.map((id) => ({ id })))[0].id);
  const picked = await rows(`select id, oracle_id, name, set_code, collector_number from printings where id in (${ids.map((i) => `'${i}'`).join(",")})`);
  write("old-core", mix(picked).map(as("old core-set twin")));
}
process.exit(0);
