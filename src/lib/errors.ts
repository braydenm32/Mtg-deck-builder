import { NextResponse } from "next/server";

/**
 * Errors a write can throw on purpose, so its route can tell "that isn't there" (404) and "that
 * can't be done" (400) from a fault on the server (500). The difference matters to the device's
 * outbox (src/lib/offline/deck-edits.ts): it drops an edit the server turned down, but waits and
 * tries again after a 500, so an edit made offline isn't lost to a brief database error.
 */

/** A deck or card the request names isn't there. */
export class NotFoundError extends Error {
  override name = "NotFoundError";
}

/** The request can't succeed as asked; the message says why, in plain words. */
export class BadRequestError extends Error {
  override name = "BadRequestError";
}

/** The response for an error from a route's work: 404 or 400 with the reason, otherwise 500. */
export function errorResponse(err: unknown): NextResponse {
  if (err instanceof NotFoundError) return NextResponse.json({ error: err.message }, { status: 404 });
  if (err instanceof BadRequestError) return NextResponse.json({ error: err.message }, { status: 400 });
  console.error(err);
  return NextResponse.json({ error: "Something went wrong on the server. Try again." }, { status: 500 });
}
