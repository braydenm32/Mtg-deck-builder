import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { journalProblems, orderProblems, type Journal } from "../scripts/check-migrations";

const root = path.join(__dirname, "..");
const journal = JSON.parse(fs.readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8")) as Journal;

/*
 * Drizzle's migrator only applies migrations newer than the last one the database has (by the
 * journal's `when`), so the order matters on the hosted database even though a fresh test database
 * applies everything. See scripts/check-migrations.ts; CI also compares a pull request with main.
 */
describe("migrations", () => {
  it("count up with no gaps, each newer than the last, and match the .sql files", () => {
    expect(journalProblems(journal, fs.readdirSync(path.join(root, "drizzle")))).toEqual([]);
  });

  const j = (...entries: [string, number][]): Journal => ({ entries: entries.map(([tag, when], idx) => ({ idx, tag, when })) });

  it("notices gaps, times out of order and files missing from either side", () => {
    const bad: Journal = { entries: [{ idx: 0, tag: "0000_a", when: 10 }, { idx: 2, tag: "0002_c", when: 5 }] };
    const problems = journalProblems(bad, ["0000_a.sql", "0001_b.sql", "meta"]);
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toMatch(/idx is 2, expected 1/);
    expect(problems.join("\n")).toMatch(/0002_c: its time .* not after 0000_a/);
    expect(problems.join("\n")).toMatch(/drizzle\/0001_b\.sql is not in/);
    expect(problems.join("\n")).toMatch(/0002_c.sql is missing/);
  });

  it("passes a branch that adds no migration, or adds newer ones", () => {
    const main = j(["0000_a", 10], ["0001_b", 20]);
    expect(orderProblems(main, main)).toEqual([]);
    expect(orderProblems(main, j(["0000_a", 10], ["0001_b", 20], ["0002_c", 30]))).toEqual([]);
    expect(orderProblems(j(), j(["0000_a", 10]))).toEqual([]);
  });

  it("fails a migration generated before the newest one on main", () => {
    // Branch generated 0002_mine at 25; meanwhile main merged 0002_theirs at 30. After a rebase that
    // keeps both (renumbered), the branch's migration is still older than main's newest.
    const main = j(["0000_a", 10], ["0001_b", 20], ["0002_theirs", 30]);
    const branch = j(["0000_a", 10], ["0001_b", 20], ["0002_theirs", 30], ["0003_mine", 25]);
    const [problem, ...rest] = orderProblems(main, branch);
    expect(rest).toEqual([]);
    expect(problem).toMatch(/0003_mine is older .* than 0002_theirs/);
    expect(problem).toMatch(/npm run db:generate/);
  });
});
