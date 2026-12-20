import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";

/*
 * The small rules behind Add cards → Type a name, kept apart from the form so they can be tested.
 */

export const CONDITIONS = ["NM", "LP", "MP", "HP", "DMG"];

/** Condition and place carry over from one add to the next, and between visits on this device. */
export type Defaults = { condition: string; location: string };
export const DEFAULTS: Defaults = { condition: "NM", location: "" };
export const DEFAULTS_KEY = "add.defaults.v1";

/** The condition and place saved on this device, or the plain defaults when there are none (or they're not valid). */
export function readDefaults(raw: string | null): Defaults {
  try {
    const d = raw ? JSON.parse(raw) : null;
    return {
      condition: typeof d?.condition === "string" && CONDITIONS.includes(d.condition) ? d.condition : DEFAULTS.condition,
      location: typeof d?.location === "string" ? d.location.slice(0, PLACE_MAX_LENGTH) : DEFAULTS.location,
    };
  } catch {
    return DEFAULTS;
  }
}

type PrintingLike = { id: string; setCode: string; setName: string; collectorNumber: string };

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
/** "063" and "63" are the same collector number. */
const normNumber = (s: string | null | undefined) => norm(s).replace(/^0+(?=\d)/, "");

/**
 * The printing to start on. An import row names its set (a code like "c21", or the set's name) and
 * collector number: start on that printing, or failing the number, the newest printing of that set.
 * Otherwise the first (newest) printing.
 */
export function pickPrinting<P extends PrintingLike>(list: P[], want?: { set?: string | null; number?: string | null }): P | undefined {
  const set = norm(want?.set);
  if (set) {
    const inSet = list.filter((p) => norm(p.setCode) === set || norm(p.setName) === set);
    const n = normNumber(want?.number);
    const exact = n ? inSet.find((p) => normNumber(p.collectorNumber) === n) : undefined;
    if (exact ?? inSet[0]) return exact ?? inSet[0];
  }
  return list[0];
}

/** The search result whose name is exactly what was typed (either face of a two-faced card counts), if any. */
export function exactResult<R extends { name: string }>(results: R[], query: string): R | undefined {
  const q = norm(query);
  if (!q) return undefined;
  // A whole name first, so "Sol Ring" never picks a "Sol Ring // Sol Ring" listed above it.
  return results.find((r) => norm(r.name) === q) ?? results.find((r) => r.name.split(" // ").some((face) => norm(face) === q));
}

/** A row an import couldn't match, opened from its review page. Saving the card marks it done. */
export type Fix = {
  batchId: number;
  rowId: number;
  done: boolean;
  /** Copies on the row, and the set and number the file gave, to start the form on. */
  qty: number;
  set?: string;
  number?: string;
  /** Where the import put rows without a place ("Put these in"), so the fix goes there too. */
  place?: string;
};

/** The import row in the address: ?fix=batch-row&qty=n&set=c21&cn=263&loc=Box%203. */
export function fixFrom(p: { get(name: string): string | null }): Fix | undefined {
  const m = p.get("fix")?.match(/^(\d+)-(\d+)$/);
  if (!m) return undefined;
  return {
    batchId: Number(m[1]),
    rowId: Number(m[2]),
    done: false,
    qty: Math.max(1, Math.min(1000, Number.parseInt(p.get("qty") ?? "", 10) || 1)),
    set: p.get("set")?.trim() || undefined,
    number: p.get("cn")?.trim() || undefined,
    place: p.get("loc")?.trim().slice(0, PLACE_MAX_LENGTH) || undefined,
  };
}

/** The address part for an import row still to fix (the reverse of fixFrom), without the name. */
export function fixParams(f: Fix, q = new URLSearchParams()): URLSearchParams {
  q.set("fix", `${f.batchId}-${f.rowId}`);
  if (f.qty > 1) q.set("qty", String(f.qty));
  if (f.set) q.set("set", f.set);
  if (f.number) q.set("cn", f.number);
  if (f.place) q.set("loc", f.place);
  return q;
}
