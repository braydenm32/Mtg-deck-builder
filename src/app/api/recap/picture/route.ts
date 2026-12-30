import { ImageResponse } from "next/og";
import { cookies } from "next/headers";
import { getDb } from "@/db/client";
import { localDay } from "@/lib/collection/reprints";
import { formatMoney } from "@/lib/money";
import { loadRecap, recapPeriod, recapStats } from "@/lib/recap";
import { USER_AGENT } from "@/lib/scryfall/client";
import { getPriceView } from "@/lib/settings";
import { THEME_COOKIE, themeFrom } from "@/lib/theme";
import { RECAP_SIZE, RecapPicture } from "@/components/share/RecapPicture";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/*
 * GET /api/recap/picture?p=2026-12: the recap as a picture to share, in the theme this device uses
 * (drawn by components/share/RecapPicture). Behind the password like every page.
 */

/** Cards pictured, and how long Scryfall gets to send each. */
const PICTURED = 3;
const WAIT_MS = 4000;

/** A card's picture as a data URL, or undefined when Scryfall can't be reached in time. */
async function picture(url: string | null): Promise<string | undefined> {
  if (!url) return undefined;
  try {
    // Scryfall turns down requests without a User-Agent and Accept header (400).
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "image/*" }, signal: AbortSignal.timeout(WAIT_MS) });
    if (!res.ok) return undefined;
    const type = res.headers.get("content-type") ?? "image/jpeg";
    return `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`;
  } catch {
    return undefined;
  }
}

export async function GET(req: Request) {
  const period = recapPeriod(new URL(req.url).searchParams.get("p") ?? undefined, localDay(new Date()));
  const [db, pv, jar] = await Promise.all([getDb(), getPriceView(), cookies()]);
  const recap = await loadRecap(db, period, { prices: !pv.hide });
  const stats = recapStats(recap, pv.hide ? undefined : (usd) => formatMoney(usd, pv) ?? "").slice(0, 4);
  const arts = (await Promise.all(recap.top.slice(0, PICTURED).map((c) => picture(c.image)))).filter((a): a is string => !!a);
  // "auto" follows the device's light or dark mode, which a server can't see: it gets the default.
  const theme = themeFrom(jar.get(THEME_COOKIE)?.value) === "kitchen" ? "kitchen" : "commandery";
  return new ImageResponse(RecapPicture({ theme, label: period.label, stats, arts, firsts: recap.firsts.slice(0, 3).map((m) => m.title) }), {
    ...RECAP_SIZE,
    headers: { "Cache-Control": "private, no-store" },
  });
}
