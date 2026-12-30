/*
 * Today's sections under "Needs you" (src/lib/today/home.ts), and which of them are switched on.
 * On its own, with nothing from the server in it, so the Settings switches can use it on the device.
 */

export const HOME_SECTIONS = [
  { key: "resume", label: "Pick up where you left off", help: "Your last deck, with its art and its next step." },
  { key: "boxes", label: "From your boxes", help: "A commander you own and haven’t built, a different one each day." },
  { key: "week", label: "This week in Commander", help: "EDHREC’s most built commanders and the cards on the rise." },
  { key: "comingUp", label: "Coming up", help: "The next set, and its cards that suit your decks." },
  { key: "lately", label: "Lately", help: "Cards added this week, your last game and your collection’s value." },
] as const;

export type HomeSection = (typeof HOME_SECTIONS)[number]["key"];
/** Saved in the app's settings: only the sections switched off are `false`. */
export type HomeChoice = Partial<Record<HomeSection, boolean>>;

/** Every section shows until it's switched off. */
export function homeShows(choice: HomeChoice | undefined, key: HomeSection): boolean {
  return choice?.[key] !== false;
}
