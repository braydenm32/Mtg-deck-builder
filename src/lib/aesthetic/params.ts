import { STRENGTHS, type Aesthetic, type Strength } from "./settings";

/*
 * A look in a page's address, so Start from a look can hand it to New deck and a reload or Back
 * keeps it: `look=fullart&look=artist:Rebecca Guay&tag=vampire&vibe=12&strict=strong`. The vibe
 * goes by ID; the page reads its name. Pure and client-safe.
 */

export type LookParams = { look?: string | string[]; tag?: string | string[]; vibe?: string | string[]; strict?: string | string[] };

const list = (v: string | string[] | undefined) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const one = (v: string | string[] | undefined) => list(v)[0];

/** The look's parts from the address (the vibe as its ID alone). Anything malformed is left out. */
export function lookFromParams(sp: LookParams): { looks: string[]; tags: string[]; vibeId?: number; strength?: Strength } {
  const looks = [...new Set(list(sp.look).map((l) => l.trim()).filter((l) => l && l.length <= 120))].slice(0, 12);
  const tags = [...new Set(list(sp.tag).map((t) => t.trim().toLowerCase()).filter((t) => /^[a-z0-9-]{1,120}$/.test(t)))].slice(0, 12);
  const id = Number(one(sp.vibe));
  const strict = one(sp.strict);
  return {
    looks,
    tags,
    ...(Number.isInteger(id) && id > 0 ? { vibeId: id } : {}),
    ...(STRENGTHS.some((s) => s.id === strict) ? { strength: strict as Strength } : {}),
  };
}

/** Adds the look to `p` (left out when there is none). */
export function lookToParams(a: Aesthetic | null | undefined, p = new URLSearchParams()): URLSearchParams {
  if (!a) return p;
  for (const l of a.looks ?? []) p.append("look", l);
  for (const t of a.tags ?? []) p.append("tag", t);
  if (a.vibe) p.set("vibe", String(a.vibe.id));
  if ((a.looks?.length || a.tags?.length || a.vibe) && a.strength) p.set("strict", a.strength);
  return p;
}

/** `path` with the look (and any other non-empty parameters) in its address. */
export function lookHref(path: string, a: Aesthetic | null | undefined, extra: Record<string, string | undefined> = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== "") p.set(k, v);
  lookToParams(a, p);
  const s = p.toString();
  return s ? `${path}?${s}` : path;
}
