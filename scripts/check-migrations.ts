/**
 * Checks the database migrations (drizzle/) are in an order the hosted database will apply.
 *
 * Drizzle's migrator applies only migrations whose journal time (`when`) is newer than the LAST one
 * already applied (node_modules/drizzle-orm/libsql/migrator.js). So a migration generated on a
 * branch before another branch's migration merged, then merged after it, is silently skipped on the
 * hosted database, while tests (which start from an empty database) still pass. The fix is to
 * regenerate it after rebasing: delete the branch's migration files and journal entry, rebase onto
 * main, and run `npm run db:generate` again.
 *
 *   npx tsx scripts/check-migrations.ts                  the journal and the .sql files agree
 *   npx tsx scripts/check-migrations.ts --base origin/main   also: every migration this branch adds
 *                                                        is newer than the newest one on main
 *
 * tests/migrations.test.ts runs the first check with the test suite; CI runs the second on pull requests.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type JournalEntry = { idx: number; when: number; tag: string };
export type Journal = { entries: JournalEntry[] };

const JOURNAL = "drizzle/meta/_journal.json";

/** Problems with one journal and the .sql files beside it (file names, e.g. "0021_vibes.sql"). */
export function journalProblems(journal: Journal, sqlFiles: string[]): string[] {
  const out: string[] = [];
  journal.entries.forEach((e, i) => {
    if (e.idx !== i) out.push(`${e.tag}: idx is ${e.idx}, expected ${i} (idx must count up from 0 with no gaps)`);
    const prev = journal.entries[i - 1];
    if (prev && !(e.when > prev.when)) out.push(`${e.tag}: its time (when ${e.when}) is not after ${prev.tag} (when ${prev.when})`);
  });
  const tags = new Set(journal.entries.map((e) => e.tag));
  const files = new Set(sqlFiles.filter((f) => f.endsWith(".sql")).map((f) => f.replace(/\.sql$/, "")));
  for (const f of files) if (!tags.has(f)) out.push(`drizzle/${f}.sql is not in ${JOURNAL} (generate migrations with npm run db:generate; never add one by hand)`);
  for (const t of tags) if (!files.has(t)) out.push(`${JOURNAL} lists ${t}, but drizzle/${t}.sql is missing`);
  return out;
}

/**
 * Problems with the migrations a branch adds, compared with its base: each must be newer than the
 * base's newest, or a database already migrated to the base would skip it. None when nothing is added.
 */
export function orderProblems(base: Journal, head: Journal): string[] {
  const known = new Set(base.entries.map((e) => e.tag));
  const newest = base.entries.reduce<JournalEntry | undefined>((a, e) => (!a || e.when > a.when ? e : a), undefined);
  if (!newest) return [];
  return head.entries
    .filter((e) => !known.has(e.tag) && !(e.when > newest.when))
    .map(
      (e) =>
        `${e.tag} is older (when ${e.when}) than ${newest.tag} (when ${newest.when}), the newest migration on the base branch, so the hosted ` +
        `database would skip it. Delete this branch's migration (its .sql, its snapshot and its journal entry), rebase onto the base branch ` +
        `and run npm run db:generate again.`,
    );
}

function main() {
  const root = process.cwd();
  const head = JSON.parse(fs.readFileSync(path.join(root, JOURNAL), "utf8")) as Journal;
  const problems = journalProblems(head, fs.readdirSync(path.join(root, "drizzle")));
  const i = process.argv.indexOf("--base");
  const baseRef = i > 0 ? process.argv[i + 1] : undefined;
  if (baseRef) {
    let text: string | undefined;
    try {
      text = execFileSync("git", ["show", `${baseRef}:${JOURNAL}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      // A missing ref is a broken CI setup, not "no migrations": say so rather than pass quietly.
      const msg = e instanceof Error ? e.message : String(e);
      if (!/does not exist|exists on disk, but not in/.test(msg)) {
        console.error(`check-migrations: couldn't read ${JOURNAL} at ${baseRef}: ${msg}`);
        process.exit(2);
      }
    }
    const base: Journal = text ? JSON.parse(text) : { entries: [] };
    problems.push(...orderProblems(base, head));
    const known = new Set(base.entries.map((e) => e.tag));
    const added = head.entries.filter((e) => !known.has(e.tag)).map((e) => e.tag);
    console.log(`check-migrations: compared with ${baseRef}; this branch adds ${added.length ? added.join(", ") : "no migrations"}`);
  }
  if (problems.length) {
    console.error(`Migration problems:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`check-migrations: ${head.entries.length} migrations in order`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
