/**
 * Measure the theme fit in src/lib/deck/themes.ts against EDHREC's theme pages, on the most-played
 * Commander cards.
 *   NODE_USE_ENV_PROXY=1 npx tsx scripts/eval-themes.mts [topN=1500] [--misses] [--only tokens,artifacts]
 * For each theme: of the top cards, those EDHREC's theme page (tags/<slug>) lists with synergy 0.1 or
 * more are taken as the theme's cards. "precision" is the share of the cards we say fit the theme that
 * EDHREC agrees with; "recall" the share of EDHREC's that we catch. EDHREC's pages only list a few
 * hundred cards and leave out the very common ones, so treat this as a guide for tuning, not truth:
 * the number to watch after a change is how precision moves without recall falling.
 */
import { toCardRow } from "@/lib/cards/rows";
import { scryfallFetch, type ScryfallCard } from "@/lib/scryfall/client";
import { parseTagPage } from "@/lib/edhrec/client";
import { THEMES, themeScore } from "@/lib/deck/themes";

const topN = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 1500);
const showMisses = process.argv.includes("--misses");
const onlyArg = process.argv.indexOf("--only");
const only = onlyArg > 0 ? process.argv[onlyArg + 1].split(",") : undefined;

type Page = { data: ScryfallCard[]; has_more: boolean; next_page?: string };

const top: ScryfallCard[] = [];
{
  let url: string | undefined = `/cards/search?order=edhrec&q=${encodeURIComponent("f:commander -t:basic")}`;
  while (url && top.length < topN) {
    const page: Page = await scryfallFetch<Page>(url);
    top.push(...page.data);
    url = page.has_more ? page.next_page?.replace("https://api.scryfall.com", "") : undefined;
  }
  top.length = Math.min(top.length, topN);
}
const cards = top.map((c) => {
  const r = toCardRow(c, new Date().toISOString())!;
  return { name: r.name, typeLine: r.typeLine ?? "", oracleText: r.oracleText ?? "", keywords: r.keywords ?? [] };
});

console.log(`top ${cards.length} Commander cards by EDHREC rank\n`);
console.log("theme                     edhrec  ours  both  precision  recall  weak-only");
for (const t of THEMES) {
  if (only && !only.includes(t.slug)) continue;
  await new Promise((r) => setTimeout(r, 1000));
  const res = await fetch(`https://json.edhrec.com/pages/tags/${t.slug}.json`, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    console.log(`${t.slug.padEnd(25)} no EDHREC page (${res.status})`);
    continue;
  }
  const page = parseTagPage(await res.json());
  const themed = new Set((page?.cards ?? []).filter((c) => c.synergy >= 0.1).map((c) => c.name));
  const theirs = new Set(cards.filter((c) => themed.has(c.name)).map((c) => c.name));
  const scores = new Map(cards.map((c) => [c.name, themeScore(c, t.slug)]));
  const mine = new Set([...scores].filter(([, s]) => s > 0).map(([n]) => n));
  const weakOnly = [...scores].filter(([, s]) => s > 0 && s < 0.5).length;
  const both = [...mine].filter((n) => theirs.has(n));
  const p = mine.size ? both.length / mine.size : 1;
  const r = theirs.size ? both.length / theirs.size : 1;
  console.log(
    `${t.slug.padEnd(25)} ${String(theirs.size).padStart(6)} ${String(mine.size).padStart(5)} ${String(both.length).padStart(5)}  ${(p * 100).toFixed(0).padStart(8)}%  ${(r * 100).toFixed(0).padStart(5)}%  ${String(weakOnly).padStart(9)}`,
  );
  if (showMisses) {
    console.log("   only ours:   ", [...mine].filter((n) => !theirs.has(n)).slice(0, 40).join("; "));
    console.log("   only EDHREC: ", [...theirs].filter((n) => !mine.has(n)).slice(0, 40).join("; "));
  }
}
