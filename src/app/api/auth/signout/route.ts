import { NextResponse } from "next/server";
import { publicUrl, SESSION_COOKIE } from "@/lib/auth";

export const runtime = "nodejs";

/**
 * POST /api/auth/signout: lock this device again (Settings › Sign out on this device). A form on
 * another site can't sign you out: a browser that says the request came from another site is sent
 * home, still signed in.
 */
export async function POST(req: Request) {
  if (req.headers.get("sec-fetch-site") === "cross-site") return NextResponse.redirect(publicUrl(req, "/"), 303);
  const res = NextResponse.redirect(publicUrl(req, "/unlock"), 303);
  res.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
