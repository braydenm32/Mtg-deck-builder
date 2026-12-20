/** Wording for the Scan page. Presentation only: nothing here decides what gets saved. */
import type { DeviceProgress } from "./device";
import { type Finish, type FinishSetting, type OwnedJob, type OwnedOutcome, type Printing, printingLabel, type ReviewItem, type ScanSettings, type ScanTarget } from "./types";

export const FINISH_LABEL: Record<Finish, string> = { nonfoil: "Non-foil", foil: "Foil", etched: "Etched" };

/** The finish setting, including Auto (the camera looks for foil). */
export const FINISH_SETTING_LABEL: Record<FinishSetting, string> = { ...FINISH_LABEL, auto: "Auto" };

/** The hint on the camera while waiting to see whether a card is foil. */
export const TILT_HINT = "Tilt the card a little so the light moves across it";

export const CONDITIONS = ["NM", "LP", "MP", "HP", "DMG"] as const;

/**
 * Where cards are being recognised, for the settings sheet: on this phone (fast, no waiting on the
 * network), still getting ready, or online only. Nothing when it hasn't been tried yet.
 */
export function deviceNote(p: DeviceProgress | undefined): string | null {
  if (!p) return null;
  if (p.stage === "ready") return "Fast scanning is on: most cards are recognised on this phone, without waiting on the connection.";
  if (p.stage === "fetching") {
    const mb = (n: number) => Math.round(n / 1e6);
    return `Getting fast scanning ready: ${mb(p.loaded)} of ${mb(p.total)} MB. It's a one-time download, and cards are read online until it's done.`;
  }
  if (p.stage === "starting") return "Getting fast scanning ready. Cards are read online until it's done.";
  if (p.reason === "data-saver") return "Data saver is on, so the one-time download for fast scanning is waiting. Cards are read online.";
  return "Fast scanning isn't available in this browser right now, so cards are read online.";
}

/** Why the camera can't run, as the page explains it. */
export type CameraProblem = "insecure" | "unsupported" | "denied" | "missing" | "busy" | "stopped" | "error";

/** "NM · Binder 3", or "NM · no place set", then where cards go when it isn't just the collection. The finish has its own control. */
export function settingsSummary(s: Pick<ScanSettings, "condition" | "location">, target: ScanTarget = { kind: "collection" }, job: OwnedJob | null = null): string {
  if (job) return jobSummary(job);
  if (target.kind === "wants") return "To the want list";
  const place = s.location.trim();
  return `${s.condition} · ${place || "no place set"}${target.kind === "deck" ? ` · into ${target.name}` : ""}`;
}

/** What Undo and Remove say happened. */
export function removedText(name: string, into?: { kind: "deck"; deck: string } | { kind: "wants" }): string {
  if (into?.kind === "wants") return `Removed ${name}. It's off the want list again.`;
  if (into?.kind === "deck") return `Removed ${name} from your collection and ${into.deck}.`;
  return `Removed ${name}. It's out of your collection again.`;
}

/** "Roaming Throne · LCI #258 · foil", with the language when it isn't English ("· JA"). */
export function entryLabel(p: Printing, finish: Finish, lang?: string): string {
  return `${p.name} · ${printingLabel(p)}${lang && lang !== "en" ? ` · ${lang.toUpperCase()}` : ""}${finish !== "nonfoil" ? ` · ${FINISH_LABEL[finish].toLowerCase()}` : ""}`;
}

/** The card was identified, but its title didn't read as English and no language was printed: ask. */
export function languageUnknown(scan: ReviewItem["scan"]): boolean {
  return scan.status !== "not-found" && !!scan.best && !scan.lang;
}

/** The question the review sheet asks, in the scanner's own terms (status and name score). */
export function reviewQuestion(item: Pick<ReviewItem, "scan" | "replaces" | "askFinish">): string {
  if (item.replaces) return "Fix this card";
  if (item.askFinish) return "Is it foil?";
  const { scan } = item;
  if (scan.status === "not-found") return "Couldn't read this card";
  if (languageUnknown(scan)) return "Which language is it?";
  if (!scan.name || scan.name.score < 0.8) return "Is this the card?";
  return "Which printing is it?";
}

/** One line under the question: what was read, and what to do. */
export function reviewHint(item: Pick<ReviewItem, "scan" | "replaces" | "askFinish" | "pile">): string {
  if (item.replaces?.owned) return "Pick the card you scanned. What the scan did for the old one is undone.";
  if (item.replaces) return "Pick the printing and finish you have. The old one comes out of your collection.";
  const where = item.pile ? `Card ${item.pile} in the tower. ` : "";
  if (item.askFinish) return `${where}The camera couldn't tell if it's foil. Pick its finish.`;
  return where + reviewHintFor(item);
}

function reviewHintFor(item: Pick<ReviewItem, "scan">): string {
  const { scan } = item;
  if (scan.status === "not-found") return "Type its name and pick the printing.";
  // The line named a language whose cards don't print the name in our letters, yet the title read as English.
  if (languageUnknown(scan) && scan.read.collector.lang) return "The language printed on it was hard to read: pick the language.";
  if (languageUnknown(scan)) return "Found by its number and picture. Its title isn't in English: pick the language.";
  if (!scan.name || scan.name.score < 0.8) return "The name was hard to read. Check it, or search for the right card.";
  // Another printing looks the same, and nothing on the card told them apart (scanner/identify.ts, `ask`).
  if (scan.ask === "list") return "Its copy from The List looks the same, apart from a small mark bottom left. Tap the one you have.";
  if (scan.ask === "promo") return "A promo copy looks the same, apart from a stamp on the art. Tap the one you have.";
  if (scan.ask === "edition") return "Reprints share this art, and the set didn't read. Tap the one you have.";
  return "Tap the printing that matches your card.";
}

export function cameraHelp(problem: CameraProblem): { title: string; body: string; retry: boolean } {
  switch (problem) {
    case "insecure":
      return {
        title: "The camera needs a secure address",
        body: "Browsers only open the camera on https:// pages. Open the app from its https address, or scan photos instead: they're read the same way.",
        retry: false,
      };
    case "unsupported":
      return {
        title: "This browser can't open the camera",
        body: "Try Safari or Chrome, or scan photos instead: they're read the same way.",
        retry: false,
      };
    case "denied":
      return {
        title: "Camera access is off",
        body: "Allow the camera for this site in your browser's site settings, then try again. Or scan photos instead: they're read the same way.",
        retry: true,
      };
    case "missing":
      return { title: "No camera found", body: "This device has no camera the browser can use. Scan photos instead.", retry: true };
    case "busy":
      return { title: "The camera is busy", body: "Another app may be using it. Close that app and try again, or scan photos instead.", retry: true };
    case "stopped":
      return { title: "The camera stopped", body: "Your scanned cards are safe. Start it again, or scan photos instead.", retry: true };
    default:
      return { title: "The camera didn't start", body: "Try again, or scan photos instead.", retry: true };
  }
}

/** A box's name as the scanner says it ("" is no box). */
export const placeName = (location: string) => location.trim() || "no box";

/** The camera's settings button while scanning cards you own: what each scan does. */
export function jobSummary(job: OwnedJob): string {
  if (job.kind === "look") return "Look up cards I own";
  if (job.kind === "move") return job.location ? `Move to ${job.location}` : "Move to: pick a box";
  return `Pull into ${job.name}`;
}

const copies = (n: number) => `${n} ${n === 1 ? "copy" : "copies"}`;

/** "2 copies (1 like this) · Bulk 1 ×2, Box A · in Korvold": what a look-up found, on one line. */
function lookupLine(a: NonNullable<Extract<OwnedOutcome, { kind: "look" }>["answer"]>): string {
  if (a.owned <= 0) return "You don't own it yet";
  const parts = [`${copies(a.owned)}${a.printing > 0 && a.printing < a.owned ? ` (${a.printing} like this)` : ""}`];
  if (a.places.length) parts.push(a.places.map((p) => `${placeName(p.location)}${a.places.length > 1 && p.copies > 1 ? ` ×${p.copies}` : ""}`).join(", "));
  const held = a.decks.map((d) => d.name);
  if (held.length) parts.push(`in ${held.length > 2 ? `${held[0]} and ${held.length - 1} other decks` : held.join(" and ")}`);
  if (a.commanderOf.length) parts.push(`leads ${a.commanderOf[0].name}`);
  return parts.join(" · ");
}

/** What scanning a card you own did, for its line in the list and the note on the camera. */
export function ownedLine(o: OwnedOutcome): string {
  if (o.kind === "look") return o.answer ? lookupLine(o.answer) : "No connection, so it couldn't be looked up";
  if (o.kind === "move") {
    if (o.already) return `Already in ${placeName(o.to)}`;
    if (o.from === null) return `Moving to ${placeName(o.to)}`;
    const note = [!o.exact && "another printing or finish", o.inDeck && "a deck still uses it"].filter(Boolean).join("; ");
    return `Moved to ${placeName(o.to)} from ${placeName(o.from)}${note ? ` (${note})` : ""}`;
  }
  if (o.held) return o.from === null ? `Into ${o.deck}` : `Into ${o.deck}, from ${placeName(o.from)}`;
  return o.idea ? `On ${o.deck}'s list (an idea holds no copies)` : `On ${o.deck}'s list, but every copy is in another deck`;
}

/** What Undo and Remove say for a card you own. */
export function ownedUndoneText(name: string, o: OwnedOutcome): string {
  if (o.kind === "look") return `Took ${name} off this list.`;
  if (o.kind === "move") return o.already ? `Took ${name} off this list.` : `Put ${name} back${o.from !== null ? ` in ${placeName(o.from)}` : ""}.`;
  return o.cardId ? `Took ${name} out of ${o.deck}.` : `Took ${name} off this list. It stays in ${o.deck}.`;
}

/** A typed name for a box: an existing box's own spelling when it's the same name in other capitals or spacing. */
export function sameBox(name: string, places: readonly string[]): string {
  const to = name.trim().replace(/\s+/g, " ");
  return places.find((p) => p.trim().toLowerCase() === to.toLowerCase()) ?? to;
}
