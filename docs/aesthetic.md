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

## Where it shows

- **Look** (deck › More): how many of the deck's cards are in the look, their pictures, then the rest
  split into "You own one in the look", "Comes in the look" (the printing to get, with its price) and
  "Not printed in this look". The look and the slider live here, with Rebuild with this look.
- **New deck**: an optional "Add a look" under the theme.
- **Overview**: a badge beside the theme, and a Look line in Deck settings.
- In a deck with a look, each card shows the picture of the copy the deck holds.

Speed: the Look tab reads the deck's cards, your copies of them and their printings, plus one pass
over your collection for the look and artist counts (`npm run bench:pages -- --only "Deck look"`).
