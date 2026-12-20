import { describe, expect, it } from "vitest";
import { isRedraw, isWrite } from "@/components/shell/fresh-after-writes";
import { AREAS, areaHref, backLink, topBar } from "@/lib/nav";

const back = (path: string) => topBar(path).back;

describe("Back on a page reached from elsewhere", () => {
  const card = "/collection/abc";

  it("returns to the deck list the card was opened from, named after the deck", () => {
    const origin = { from: "/decks/2/cards?group=type", label: "Elas il-Kor" };
    expect(backLink(card, back(card), null, origin)).toEqual({ href: "/decks/2/cards?group=type", label: "Elas il-Kor", returns: true });
  });

  it("keeps the usual parent link with no origin (a fresh load, a shared link, another tab)", () => {
    expect(backLink(card, back(card), null, null)).toEqual({ href: "/collection", label: "Collection", returns: false });
    expect(backLink(card, back(card), "/collection?q=bolt", null)).toEqual({ href: "/collection?q=bolt", label: "Collection", returns: false });
  });

  it("keeps the parent link when the card was opened from its parent, as before", () => {
    const origin = { from: "/collection?q=bolt", label: "Collection" };
    expect(backLink(card, back(card), "/collection?q=bolt", origin)).toEqual({ href: "/collection?q=bolt", label: "Collection", returns: false });
  });

  it("only changes Back on child pages: a deck's tabs keep Decks", () => {
    const origin = { from: "/collection/abc", label: "Sol Ring" };
    expect(backLink("/decks/2/cards", back("/decks/2/cards"), null, origin)).toEqual({ href: "/decks", label: "Decks", returns: false });
  });

  it("cuts a long name short so the title still fits", () => {
    const origin = { from: "/decks/7", label: "Atraxa, Praetors' Voice superfriends" };
    expect(backLink(card, back(card), null, origin)?.label).toBe("Atraxa, Praetors'…");
  });

  it("ignores an origin with no title to show", () => {
    expect(backLink(card, back(card), null, { from: "/decks/2", label: " " })?.returns).toBe(false);
  });
});

describe("Add opens where you left off", () => {
  const add = AREAS.find((a) => a.id === "add")!;
  const today = AREAS.find((a) => a.id === "today")!;

  it("is off unless turned on: the phone's Add opens Scan, the laptop's Type a name", () => {
    expect(areaHref(add, { phone: true, lastAdd: "/import" })).toBe("/scan");
    expect(areaHref(add, { phone: false, rememberAdd: false, lastAdd: "/import" })).toBe("/collection/add");
  });

  it("when on, opens the Add tab used last on this device", () => {
    expect(areaHref(add, { phone: true, rememberAdd: true, lastAdd: "/collection/add" })).toBe("/collection/add");
    expect(areaHref(add, { phone: false, rememberAdd: true, lastAdd: "/scan" })).toBe("/scan");
    expect(areaHref(add, { phone: true, rememberAdd: true, lastAdd: null })).toBe("/scan");
    expect(areaHref(add, { phone: true, rememberAdd: true, lastAdd: "/decks" })).toBe("/scan");
  });

  it("leaves the other areas alone", () => {
    expect(areaHref(today, { phone: true, rememberAdd: true, lastAdd: "/import" })).toBe("/");
  });
});

describe("pages are redrawn after a change", () => {
  const origin = "https://tutor.example";
  const u = (p: string) => new URL(p, origin);
  it("counts changes to the app's own data", () => {
    expect(isWrite("POST", u("/api/collection/items"), origin)).toBe(true);
    expect(isWrite("patch", u("/api/decks/3"), origin)).toBe(true);
    expect(isWrite("DELETE", u("/api/collection/items/4"), origin)).toBe(true);
  });
  it("skips reads, look-ups sent with POST, and other sites", () => {
    expect(isWrite("GET", u("/api/search?q=sol"), origin)).toBe(false);
    expect(isWrite("POST", u("/api/scan"), origin)).toBe(false);
    expect(isWrite("POST", u("/api/scan?kind=photo"), origin)).toBe(false);
    expect(isWrite("POST", u("/api/import/preview"), origin)).toBe(false);
    expect(isWrite("POST", new URL("https://api.scryfall.com/cards/collection"), origin)).toBe(false);
    expect(isWrite("POST", u("/collection"), origin)).toBe(false);
  });
  it("knows a redraw of the page on screen from a prefetch or another page", () => {
    const here = { origin, pathname: "/collection/abc" };
    expect(isRedraw(new Headers({ RSC: "1" }), u("/collection/abc?_rsc=x1"), here)).toBe(true);
    expect(isRedraw(new Headers({ RSC: "1", "Next-Router-Prefetch": "1" }), u("/collection/abc?_rsc=x1"), here)).toBe(false);
    expect(isRedraw(new Headers({ RSC: "1" }), u("/decks?_rsc=x1"), here)).toBe(false);
    expect(isRedraw(new Headers(), u("/collection/abc"), here)).toBe(false);
  });
});
