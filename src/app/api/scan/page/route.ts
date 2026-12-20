import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { PAGE_LAYOUTS } from "@/scanner/page";
import { scanPage, type PageAnswer, type PocketAnswer } from "@/scanner/page-scan";
import { decodeImage, getRecognizerDeps, NoCardDataError } from "@/scanner/server";
import sharp from "sharp";

export const runtime = "nodejs";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CANDIDATES = 16;
const PHOTO_MAX = 3000;

/**
 * POST /api/scan/page?pockets=9|12|4   body: a photo of a binder page
 *
 * -> PageAnswer: each pocket's reading (sure, printing guessed, asks, or empty) with a small
 *    picture of the card as it was flattened. Nothing is added: the page shows every pocket
 *    for a check, and its Add sends the ticked ones the way any scan is added.
 */
export async function POST(req: Request) {
  const pockets = new URL(req.url).searchParams.get("pockets") ?? "9";
  const layout = pockets in PAGE_LAYOUTS ? PAGE_LAYOUTS[pockets as keyof typeof PAGE_LAYOUTS] : undefined;
  if (!layout) return NextResponse.json({ error: "Pockets must be 4, 9 or 12" }, { status: 400 });
  const body = Buffer.from(await req.arrayBuffer());
  if (!body.length) return NextResponse.json({ error: "Send a photo in the request body" }, { status: 400 });
  if (body.length > MAX_BYTES) return NextResponse.json({ error: "Photo too large (8 MB max)" }, { status: 413 });

  let answer: PageAnswer;
  try {
    const deps = await getRecognizerDeps(await getDb());
    // Keep the phone's full detail up to 3000 px: each card is a ninth of the photo, and its
    // collector line has to stay legible.
    const resized = await sharp(body).rotate().resize({ height: PHOTO_MAX, width: PHOTO_MAX, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 92 }).toBuffer();
    const result = await scanPage(await decodeImage(resized), deps, layout);
    const pockets: PocketAnswer[] = await Promise.all(
      result.cells.map(async (c) => ({
        row: c.row,
        col: c.col,
        state: c.state,
        ...(c.why ? { why: c.why } : {}),
        ...(c.scan ? { scan: { ...c.scan, candidates: c.scan.candidates.slice(0, MAX_CANDIDATES) } } : {}),
        ...(c.state === "empty" ? {} : { preview: await preview(c.card) }),
      })),
    );
    answer = { found: !!result.grid, cols: layout.cols, rows: layout.rows, pockets, timingsMs: result.timingsMs };
  } catch (e) {
    if (e instanceof NoCardDataError) return NextResponse.json({ error: e.message }, { status: 503 });
    const message = e instanceof Error ? e.message : String(e);
    if (/unsupported image format|Input buffer/i.test(message)) {
      return NextResponse.json({ error: "That file isn't a photo we can read" }, { status: 415 });
    }
    console.error("page scan failed", e);
    return NextResponse.json({ error: "Scan failed: " + message }, { status: 500 });
  }
  return NextResponse.json(answer);
}

async function preview(card: { width: number; height: number; data: Uint8ClampedArray }): Promise<string> {
  const jpeg = await sharp(Buffer.from(card.data.buffer, card.data.byteOffset, card.data.length), { raw: { width: card.width, height: card.height, channels: 4 } })
    .resize(240)
    .jpeg({ quality: 72 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}
