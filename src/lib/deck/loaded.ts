import type { DeckView } from "./store";

/**
 * A deck as the deck pages load it (getDeck / deckViews in ./store): the deck, its cards with their
 * state and pictures, and its numbers. Types only, so client code and the device's copy of a deck
 * (src/lib/offline) can use them without pulling in the server.
 */
export type LoadedDeck = DeckView;
export type DeckRow = LoadedDeck["cards"][number];
