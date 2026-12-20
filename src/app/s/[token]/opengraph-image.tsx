import { ImageResponse } from "next/og";
import { getDb } from "@/db/client";
import { previewLine, sharedPreview } from "@/lib/deck/share";
import { USER_AGENT } from "@/lib/scryfall/client";

/*
 * The picture a chat app shows for a deck's read-only link (/s/<token>/opengraph-image): the
 * commander, the deck's name and its bracket, in the app's own night-violet colours (the dark theme's
 * tokens in globals.css, written out: an image can't read CSS). Reachable without the password like
 * the page itself (isPublic in src/middleware.ts covers /s/), and it shows nothing the page doesn't.
 * A link that's been turned off gets 404.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const alt = "A Commander deck from MTG Deck Tutor";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// --background, --panel, --line, --foreground, --muted, --accent-text and --grad (dark theme).
const INK = { background: "#0f0c1b", panel: "#18142a", line: "#2a2440", foreground: "#f4f1fb", muted: "#a49cba", accent: "#f0abfc", grad: "linear-gradient(90deg, #7c3aed, #db2777)" };

/** The commander's picture as a data URL, or undefined when Scryfall can't be reached in time. */
async function picture(url: string | null): Promise<string | undefined> {
  if (!url) return undefined;
  try {
    // Scryfall turns down requests without a User-Agent and Accept header (400).
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "image/*" }, signal: AbortSignal.timeout(4000) });
    if (!res.ok) return undefined;
    const type = res.headers.get("content-type") ?? "image/jpeg";
    return `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`;
  } catch {
    return undefined;
  }
}

export default async function OpenGraphImage({ params }: { params: Promise<{ token: string }> | { token: string } }) {
  const { token } = await params;
  const p = await sharedPreview(await getDb(), token);
  if (!p) return new Response("Not found", { status: 404 });
  const art = await picture(p.commanders[0]?.imageNormal ?? null);
  const line = previewLine(p);
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: INK.background, color: INK.foreground, padding: 48, gap: 48, alignItems: "center" }}>
        {art ? (
          <img src={art} alt="" width={382} height={532} style={{ borderRadius: 20, border: `2px solid ${INK.line}` }} />
        ) : (
          <div style={{ width: 382, height: 532, borderRadius: 20, background: INK.panel, border: `2px solid ${INK.line}`, display: "flex" }} />
        )}
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0, gap: 20 }}>
          <div style={{ fontSize: 26, color: INK.muted, letterSpacing: 2, textTransform: "uppercase" }}>Commander deck</div>
          <div style={{ fontSize: p.name.length > 28 ? 56 : 68, lineHeight: 1.1, fontWeight: 700 }}>{p.name}</div>
          <div style={{ fontSize: 30, color: INK.accent, lineHeight: 1.3 }}>{line}</div>
          <div style={{ display: "flex", height: 6, width: 160, borderRadius: 3, background: INK.grad, marginTop: 12 }} />
          <div style={{ fontSize: 24, color: INK.muted, marginTop: 8 }}>MTG Deck Tutor</div>
        </div>
      </div>
    ),
    { ...size, headers: { "Cache-Control": "public, max-age=600" } },
  );
}
