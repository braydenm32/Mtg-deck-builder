/**
 * Which database the environment names (no imports, so the middleware can use it too).
 *
 * A Vercel preview (a pull request's own deployment) runs code that isn't merged yet, and opening
 * the database runs that code's migrations. So a preview never uses the live database: only
 * PREVIEW_DATABASE_URL (with PREVIEW_DATABASE_AUTH_TOKEN), a separate one for trying changes. Without
 * it a preview says it has no database (src/middleware.ts) instead of touching your collection.
 */

export const isPreview = () => process.env.VERCEL_ENV === "preview";

/** The database address from the environment, or undefined when there's none. */
export function envDatabaseUrl(): string | undefined {
  if (isPreview()) return process.env.PREVIEW_DATABASE_URL || undefined;
  return process.env.DATABASE_URL || process.env.TURSO_DATABASE_URL || undefined;
}

export function envDatabaseToken(): string | undefined {
  if (isPreview()) return process.env.PREVIEW_DATABASE_AUTH_TOKEN || undefined;
  return process.env.DATABASE_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN || undefined;
}

export const PREVIEW_WITHOUT_DATABASE =
  "This is a preview of a change that isn’t live yet. Previews don’t use your real collection, so this one has no database. To try previews with data, give them their own Turso database: in Vercel, add PREVIEW_DATABASE_URL and PREVIEW_DATABASE_AUTH_TOKEN for the Preview environment only, then redeploy.";
