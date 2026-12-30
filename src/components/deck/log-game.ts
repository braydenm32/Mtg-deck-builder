"use client";

import type { GameLogBody } from "@/lib/offline/deck-edits";
import { describeGame } from "@/lib/offline/deck-edits";
import { editStatus, flushOutbox, queueDeckEdit } from "@/lib/offline/outbox";
import { rememberFriends, rememberOpponents } from "./PodFields";

/**
 * Log a game through the device's outbox (src/lib/offline/outbox.ts), so a game logged at the table
 * with no signal is kept on this phone and sent when it's back, once: its key goes as the
 * Idempotency-Key. Resolves to where it ended up, with the toast's words.
 */
export async function logGameFromDevice(deckId: number, game: GameLogBody): Promise<{ status: "sent" | "waiting" | "failed"; message: string }> {
  rememberOpponents(game.pod?.opponents);
  rememberFriends(game.pod?.who);
  const key = queueDeckEdit({ kind: "game", deckId, game });
  await flushOutbox();
  const status = editStatus(key);
  const message =
    status === "sent"
      ? describeGame(game)
      : status === "waiting"
        ? "Saved on this phone. It goes in the game log when you’re back online."
        : "That game didn’t save. The deck may have been deleted.";
  return { status, message };
}
