/** An oracle tag as typed after otag: ("Mass Bounce", "mass_bounce" -> "mass-bounce"). Pure (the Collection search's parser runs on the device too). */
export function tagSlug(typed: string): string {
  return typed
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
