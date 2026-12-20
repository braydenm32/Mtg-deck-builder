import type { BuildNote as Note } from "@/lib/deck/status";

/** EDHREC's bracket pages, by the names it still uses (src/lib/edhrec/client.ts BRACKET_PAGE). */
const BRACKET_OF_PAGE: Record<string, number> = { exhibition: 1, core: 2, upgraded: 3, optimized: 4 };

/**
 * What the deck's last build did and why, as one line on the Overview that opens to the builder's
 * notes: how the land count was chosen, which EDHREC data it used, the filler picks, what it left out,
 * and a two-card combo Commander Spellbook found after the build. Saved with the deck (settings.lastBuild),
 * so the notes are still there after a reload. No server code (drawn on the device too).
 */
export function BuildNote({ note, commander }: { note?: Note; commander: string }) {
  if (!note) return null;
  const who = commander.split(",")[0].split(" // ")[0];
  const bracket = note.edhrec ? BRACKET_OF_PAGE[note.edhrec] : undefined;
  const found = note.found ?? [];
  const items = [
    ...found.map((c) => ({ warn: true, text: `Commander Spellbook found a two-card combo after the build: ${c}. Rebuild to leave one piece out.` })),
    ...(note.lands ? [{ warn: false, text: note.lands }] : []),
    ...(bracket ? [{ warn: false, text: `Card choices from EDHREC's Bracket ${bracket} decks for ${who}.` }] : []),
    ...(note.filler
      ? [{ warn: false, text: `${note.filler} filler card${note.filler === 1 ? "" : "s"}: fewer than 1% of ${who} decks on EDHREC play ${note.filler === 1 ? "it" : "them"}, and ${note.filler === 1 ? "it doesn't" : "they don't"} fit the theme. Upgrades lists better ones.` }]
      : []),
    ...note.warnings.map((w) => ({ warn: false, text: w })),
  ];
  const summary = [
    note.filler ? `${note.filler} filler card${note.filler === 1 ? "" : "s"}` : "no filler",
    note.warnings.length ? `${note.warnings.length} note${note.warnings.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return (
    <details className="group text-sm">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-muted">
        <span className="min-w-0 flex-1">
          Last build: {summary.join(" · ")}
          {found.length > 0 && <span className="text-warn"> · combo found</span>}
        </span>
        <span className="shrink-0 font-medium text-accent group-open:hidden">Why</span>
      </summary>
      <ul className="space-y-1.5 pb-1">
        {items.map((x, i) => (
          <li key={i} className={`flex gap-2 ${x.warn ? "text-warn" : "text-muted"}`}>
            <span aria-hidden>•</span>
            <span className="min-w-0">{x.text}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
