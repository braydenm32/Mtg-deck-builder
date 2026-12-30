/**
 * How a screen was last shown on this device (rows or pictures), so it opens the same way next time.
 * A cookie per screen, like the theme (src/lib/theme.ts): a phone and a laptop can differ. The address
 * still wins (`?view=`), so a link to a view opens that view.
 */
export const VIEWS = {
  /** Collection: rows, or a grid of card pictures. */
  collection: { cookie: "view-collection", options: ["list", "grid"], fallback: "list" },
  /** A deck's Cards tab: rows, or piles of card pictures. */
  deck: { cookie: "view-deck", options: ["list", "stacks"], fallback: "list" },
  /** My decks: art tiles, or the smaller rows. */
  decks: { cookie: "view-decks", options: ["tiles", "rows"], fallback: "tiles" },
} as const;

export type Screen = keyof typeof VIEWS;
export type ViewOf<S extends Screen> = (typeof VIEWS)[S]["options"][number];

/** The view to show: the address's when it names one, else the one this device used last, else the screen's own. */
export function chooseView<S extends Screen>(screen: S, param: string | string[] | undefined, saved: string | undefined): ViewOf<S> {
  const { options, fallback } = VIEWS[screen];
  const known = (v: unknown): v is ViewOf<S> => typeof v === "string" && (options as readonly string[]).includes(v);
  return known(param) ? param : known(saved) ? saved : fallback;
}

/** The saved view out of a `document.cookie` string (the deck tabs drawn on the device read it there). */
export function savedView(screen: Screen, cookies: string): string | undefined {
  const name = VIEWS[screen].cookie;
  for (const part of cookies.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}
