import { safeEqual } from "@/lib/auth";

/**
 * Is this request from the scheduler? The lock lets /api/cron/ through (src/middleware.ts), so each
 * scheduled route asks this first. Only `Authorization: Bearer <CRON_SECRET>` counts: Vercel's
 * scheduler sends it once CRON_SECRET is set, and so does the nightly backup job. With no
 * CRON_SECRET nobody gets in (a user agent is not a key: anyone can send one), so the nightly jobs
 * don't run; the app still checks prices and card data when you open it.
 */
export function fromScheduler(req: Request, secret = process.env.CRON_SECRET): boolean {
  return !!secret && safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`);
}
