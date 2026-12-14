# Decks built around a look

Brayden asked (9 Dec 2026) to build decks around how cards look, not only what they do: full-art
only, or a theme plus a vibe ("Vampires" + "sexy"). A deck's **look** is a second layer on top of its
theme, kept in its build settings (`decks.settings.aesthetic`, `src/lib/aesthetic/settings.ts`).

## How strict

One slider, three stops:

- **Prefer**: cards in the look score a little higher (about the weight of a theme card), so they win close calls.
- **Strongly prefer**: cards in the look come first unless they're weak for the deck.
- **Only**: nothing out of the look, apart from basic lands and cards you locked. The deck can come out short; the builder then adds lands and says so, and suggests cards to buy that come in the look.

For a card you own, the look is your copy's (your free copies; a deck holds your full-art copy over a
plain one). For a card to buy, it's the best printing there is, and the deck shows that printing.

## Printing looks

Each printing's looks are worked out from Scryfall's fields when the cards are downloaded
(`printingLooks` in `src/lib/aesthetic/looks.ts`) and kept in `printings.looks`:

| Look | From Scryfall |
| --- | --- |
| Full art | `full_art`, or frame effect `fullart` |
| Borderless | `border_color: borderless` |
| Showcase | frame effect `showcase` |
| Extended art | frame effect `extendedart` |
| Retro frame | `frame` 1993 or 1997 |
| Foil / Etched foil | the printing's finishes; a copy only counts in the finish you hold (`copyLooks`) |
| Textless | `textless` |
| Secret Lair | set `sld` / `slp` |
| Art by … | `artist`, stored as `artist:Name` |

A card's `cards.looks` holds every look any of its printings has (worked out in SQL at the end of
each download), so the builder knows a card comes full art without reading its printings.

Adding `printings.looks` and `printings.illustration_id` needed the printings downloaded again:
`PRINTING_DATA_VERSION` in `src/lib/cards/sync.ts` makes the next download fetch them even when
they're fresh, and Today (or the Look tab) starts that download.

## What the art shows (art tags)

Scryfall's Tagger lets people tag what each picture shows (vampire, full moon, skull, cleavage,
cute), and Scryfall publishes those tags as the `art_tags` bulk download (about 12,000 tags and
half a million taggings). A deck's look can ask for any of them (`aesthetic.tags`, by slug); a copy
or printing then needs a picture with one of those tags, and one of the printing looks too when the
deck asks for both.

- `src/lib/aesthetic/art-tags.ts` downloads the tags with the card data (`refreshCardData`, and
  `npm run sync:cards`, which takes `--tags file` for a local copy) into `art_tags`: one row per
  tag, its pictures packed as 22-character IDs (about 11 MB in all), its narrower tags (`children`:
  "baron-sengir" under "vampire") and aliases. A tag's pictures include its narrower tags' pictures.
- The picker's list (tags with at least 3 pictures, with their counts) is one `meta` row, searched
  in memory (`GET /api/aesthetic/tags?q=`).
- Fits go through the artwork ID (`printings.illustration_id`): the deck's tags give a set of
  pictures, then the printings with those pictures (`lookFitter` in `src/lib/aesthetic/data.ts`).
  Nothing reads the whole printings table.
- If the tag download fails, the cards still count as downloaded; it's tried again a day later.

## Vibes

A look can also have a vibe ("sexy", "cozy", "creepy"), scored from the artwork itself with CLIP:
see docs/vibes.md.

## Where it shows

- **Look** (deck › More): how many of the deck's cards are in the look, their pictures, then the rest
  split into "You own one in the look", "Comes in the look" (the printing to get, with its price) and
  "Not printed in this look". The look and the slider live here, with Rebuild with this look.
- **Start from a look** (Decks › More, and links on New deck and Find a commander; `/decks/look`): the
  look leads instead of a theme (Brayden, 10 Dec 2026). Pick a vibe, what the art shows or a printing look
  (and colours if you like) and see commanders whose own art is in the look: yours first, then others to
  buy or proxy, each showing the printing in the look. Ranked by `commandersForLook`
  (`src/lib/aesthetic/commanders.ts`): the commander's art fit counts most (8×; with a vibe, also how
  strongly its art has it), then how many of your cards in its colours fit (log), then popularity.
  A commander's arrow opens New deck with the look in the address (`look`, `tag`, `vibe`, `strict`:
  `src/lib/aesthetic/params.ts`), set to Strongly prefer by default; the theme step is then optional.
  Reads your copies once, the commanders from the in-memory card names, and for printing looks each
  commander's `cards.looks` by ID (kept with the card names), never a whole table.
- **Find a commander with a theme and a look** (Brayden, 14 Dec 2026: "theme AS WELL AS vibe"):
  once a theme is picked, "Add a look" (under Mix in another) adds a vibe, art tags or printing looks;
  on Start from a look, "Add a theme too" does the same from the other side. Both land on
  `/decks/commanders?theme=…&look=…&vibe=…`, where both lists keep only commanders that suit the
  theme (as Find a commander suggests them: yours that play it, EDHREC lists for it or have 10+ of your
  cards for it; others that play it or EDHREC lists) and the look (as above). `commandersForLook(…, { theme })`
  ranks them by theme score plus art fit (4×) plus your cards that fit both (log); a mix puts ones that
  suit every theme first. More (`/api/commanders/suggest` with the look) and the arrow into New deck
  carry the look; removing the last theme goes back to Start from a look. The theme needs each
  commander's rules text, read by ID and kept with the card names, like `cards.looks`.
- **New deck**: an optional "Add a look" under the theme (open, and called Look, when it came from Start from a look).
- **Overview**: a badge beside the theme, and a Look line in Deck settings.
- In a deck with a look, each card shows the picture of the copy the deck holds.

Speed: with art tags, the builder and Look tab also read the tags' rows and the printings with
those pictures (a few hundred to a few thousand rows). The Look tab reads the deck's cards, your copies of them and their printings, plus one pass
over your collection for the look and artist counts (`npm run bench:pages -- --only "Deck look"`).
