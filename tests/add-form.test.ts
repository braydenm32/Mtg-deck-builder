import { describe, expect, it } from "vitest";
import { DEFAULTS, exactResult, fixFrom, fixParams, pickPrinting, readDefaults } from "@/components/add/form";
import { PLACE_MAX_LENGTH } from "@/lib/collection/limits";

/* The rules behind Add cards → Type a name (src/components/add/form.ts). */

const p = (setCode: string, collectorNumber: string, setName = setCode.toUpperCase()) => ({ id: `${setCode}-${collectorNumber}`, setCode, setName, collectorNumber });
// Newest first, as /api/cards/lookup lists them.
const BOLT = [p("clu", "141"), p("2x2", "117"), p("a25", "141", "Masters 25"), p("m10", "146", "Magic 2010"), p("m10", "333", "Magic 2010"), p("lea", "161", "Limited Edition Alpha")];

describe("the printing the form starts on", () => {
  it("is the newest when nothing is asked for", () => {
    expect(pickPrinting(BOLT)?.id).toBe("clu-141");
    expect(pickPrinting(BOLT, { set: "", number: "146" })?.id).toBe("clu-141");
  });

  it("is the import row's own printing, by set code and number", () => {
    expect(pickPrinting(BOLT, { set: "M10", number: "146" })?.id).toBe("m10-146");
    expect(pickPrinting(BOLT, { set: "m10", number: "333" })?.id).toBe("m10-333");
    // Leading zeros in the file don't matter.
    expect(pickPrinting(BOLT, { set: "a25", number: "0141" })?.id).toBe("a25-141");
  });

  it("matches a set given by its name", () => {
    expect(pickPrinting(BOLT, { set: "masters 25", number: "141" })?.id).toBe("a25-141");
  });

  it("falls back to the newest of that set when the number isn't one of it", () => {
    expect(pickPrinting(BOLT, { set: "m10", number: "999" })?.id).toBe("m10-146");
    expect(pickPrinting(BOLT, { set: "lea" })?.id).toBe("lea-161");
  });

  it("falls back to the newest printing when the set isn't one of the card's", () => {
    expect(pickPrinting(BOLT, { set: "c21", number: "263" })?.id).toBe("clu-141");
    expect(pickPrinting([], { set: "c21" })).toBeUndefined();
  });
});

describe("a search result that is exactly the name", () => {
  const results = [{ name: "Lightning Bolt" }, { name: "Lightning Helix" }, { name: "Delver of Secrets // Insectile Aberration" }];

  it("matches whole names, ignoring case and spaces around", () => {
    expect(exactResult(results, " lightning bolt ")?.name).toBe("Lightning Bolt");
    expect(exactResult(results, "Lightning")).toBeUndefined();
    expect(exactResult(results, "")).toBeUndefined();
  });

  it("prefers the whole name to a face of another card", () => {
    expect(exactResult([{ name: "Sol Ring // Sol Ring" }, { name: "Sol Ring" }], "sol ring")?.name).toBe("Sol Ring");
  });

  it("matches either face of a two-faced card", () => {
    expect(exactResult(results, "Delver of Secrets")?.name).toBe("Delver of Secrets // Insectile Aberration");
    expect(exactResult(results, "insectile aberration")?.name).toBe("Delver of Secrets // Insectile Aberration");
  });
});

describe("the condition and place kept on the device", () => {
  it("reads what was saved", () => {
    expect(readDefaults(JSON.stringify({ condition: "LP", location: "Box 3" }))).toEqual({ condition: "LP", location: "Box 3" });
  });

  it("falls back to the plain defaults for nothing, junk, or a condition that isn't one", () => {
    expect(readDefaults(null)).toEqual(DEFAULTS);
    expect(readDefaults("{not json")).toEqual(DEFAULTS);
    expect(readDefaults(JSON.stringify({ condition: "mint", location: 3 }))).toEqual(DEFAULTS);
    expect(readDefaults(JSON.stringify({ location: "Binder 1" }))).toEqual({ condition: "NM", location: "Binder 1" });
  });

  it("keeps a place to the place limit", () => {
    expect(readDefaults(JSON.stringify({ condition: "NM", location: "x".repeat(500) })).location).toHaveLength(PLACE_MAX_LENGTH);
  });
});

describe("an import row in the address", () => {
  it("reads back what the review page wrote", () => {
    const fix = { batchId: 7, rowId: 42, done: false, qty: 3, set: "c21", number: "263", place: "Box 3" };
    const q = fixParams(fix, new URLSearchParams({ q: "Sol Ring" }));
    expect(q.toString()).toBe("q=Sol+Ring&fix=7-42&qty=3&set=c21&cn=263&loc=Box+3");
    expect(fixFrom(q)).toEqual(fix);
  });

  it("leaves out what the row doesn't have", () => {
    expect(fixParams({ batchId: 7, rowId: 42, done: false, qty: 1 }).toString()).toBe("fix=7-42");
    expect(fixFrom(new URLSearchParams("fix=7-42&qty=junk"))).toEqual({ batchId: 7, rowId: 42, done: false, qty: 1, set: undefined, number: undefined, place: undefined });
    expect(fixFrom(new URLSearchParams("fix=nope"))).toBeUndefined();
    expect(fixFrom(new URLSearchParams("qty=4"))).toBeUndefined();
  });
});
