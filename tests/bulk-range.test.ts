import { describe, expect, it } from "vitest";
import { rangeBetween, tickRange } from "@/components/collection/bulk-range";

describe("range select", () => {
  const order = ["a", "b", "c", "d", "e"];
  it("ticks from the last card tapped to this one, either way round", () => {
    expect(rangeBetween(order, "b", "d")).toEqual(["b", "c", "d"]);
    expect(rangeBetween(order, "e", "c")).toEqual(["c", "d", "e"]);
    expect(rangeBetween(order, "c", "c")).toEqual(["c"]);
  });
  it("ticks just the card when the first one isn't on this page", () => {
    expect(rangeBetween(order, null, "c")).toEqual(["c"]);
    expect(rangeBetween(order, "zz", "c")).toEqual(["c"]);
    expect(rangeBetween(order, "a", "zz")).toEqual([]);
  });
  it("adds to what is already ticked", () => {
    expect([...tickRange(new Set(["a", "e"]), order, "b", "c")].sort()).toEqual(["a", "b", "c", "e"]);
  });
});
