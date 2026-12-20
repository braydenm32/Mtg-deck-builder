import fs from "node:fs";
import type { NextConfig } from "next";

/**
 * On Vercel the big data files are NOT packed into the functions: every deployment keeps a copy of
 * every function, and with them inside (the vibes artwork index alone went into all of them) the
 * free plan's 10 GB of function storage filled in a day. scripts/server-data.mjs lists them (and
 * puts them in public/server-data/), and the server fetches each once (src/lib/data-files.ts).
 * Elsewhere (`npm start`, NEXT_OUTPUT=standalone) they're traced in and read from disk as before.
 * LEAN_FUNCTIONS=1 builds the Vercel way anywhere, to check it.
 */
const lean = process.env.VERCEL === "1" || process.env.LEAN_FUNCTIONS === "1";
const serverData = lean && fs.existsSync("server-data.json") ? fs.readFileSync("server-data.json", "utf8") : "{}";
// Where to fetch them from, as known at build time, in case Vercel's system variables aren't
// exposed to the running functions (a project setting).
const buildEnv = ["VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_GIT_REPO_OWNER", "VERCEL_GIT_REPO_SLUG", "VERCEL_GIT_COMMIT_SHA"] as const;
const serverDataFrom = JSON.stringify(lean ? Object.fromEntries(buildEnv.filter((k) => process.env[k]).map((k) => [k, process.env[k]])) : {});

// Tesseract's Node worker loads one build of its engine as .js + .wasm (which one depends on the
// CPU, and tesseract.js 7 picks the full build even for LSTM-only); the .wasm.js copies (for
// browsers, 26 MB) are never loaded on the server.
const tesseractCore = ["", "-simd", "-relaxedsimd", "-lstm", "-simd-lstm", "-relaxedsimd-lstm"].flatMap((v) => [
  `./node_modules/tesseract.js-core/tesseract-core${v}.js`,
  `./node_modules/tesseract.js-core/tesseract-core${v}.wasm`,
]);

const nextConfig: NextConfig = {
  // Native SQLite driver: load it from node_modules at runtime instead of bundling it.
  serverExternalPackages: ["@libsql/client", "libsql", "tesseract.js", "sharp"],
  // BUILT_ON_VERCEL: a Vercel build keeps the app locked whatever reaches the running functions (src/lib/auth.ts).
  env: { SERVER_DATA_FILES: serverData, SERVER_DATA_FROM: serverDataFrom, BUILT_ON_VERCEL: process.env.VERCEL === "1" ? "1" : "" },
  // Files read at runtime by path rather than imported, which Vercel's bundler can't see on its own:
  // the database migrations (src/db/client.ts), the OCR engine (src/scanner/server.ts), and off
  // Vercel the data files above.
  outputFileTracingIncludes: {
    "/**": ["./drizzle/**/*", ...(lean ? [] : ["./vibe-data/art-vibes.bin"])],
    // CLIP's text encoder: only where a vibe is made or reworded.
    ...(lean ? {} : { "/api/vibes/**": ["./vibe-data/clip-*"] }),
    "/api/scan": [
      ...(lean ? [] : ["./scanner-data/art-net.bin", "./scanner-data/art-index.bin"]),
      "./node_modules/@tesseract.js-data/eng/4.0.0_best_int/**/*",
      "./node_modules/tesseract.js/src/worker-script/**/*",
      "./node_modules/tesseract.js-core/package.json",
      ...tesseractCore,
    ],
  },
  outputFileTracingExcludes: {
    "/**": [
      // Data files reach the server another way (above), and the phone's copies are static files.
      ...(lean ? ["./vibe-data/**/*", "./scanner-data/**/*"] : []),
      "./node_modules/tesseract.js-core/*.wasm.js",
      // sharp for Alpine Linux; Vercel (and most hosts) run glibc and use @img/sharp-libvips-linux-x64.
      "./node_modules/@img/sharp-libvips-linuxmusl-*/**/*",
      "./node_modules/@img/sharp-linuxmusl-*/**/*",
      // On Vercel the database is always Turso over HTTPS (@libsql/client/web, src/db/client.ts):
      // the native SQLite engine (10 MB, in every function) is for a database file on disk.
      ...(lean ? ["./node_modules/@libsql/linux-*/**/*", "./node_modules/@libsql/darwin-*/**/*", "./node_modules/@libsql/win32-*/**/*"] : []),
      // A database file on this machine (./data/mtg.db, well over 100 MB with card data) is never
      // part of a Vercel function; without this the size check fails wherever the app has been run.
      ...(lean ? ["./data/**/*"] : []),
    ],
  },
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" as const } : {}),
  poweredByHeader: false,
  // A page you saw in the last 30 seconds opens again from memory instead of asking the server (a deck's
  // tabs, Collection and back). Every change clears them: pages redraw with router.refresh(), and
  // src/components/shell/fresh-after-writes.ts does it for any change that doesn't.
  experimental: { staleTimes: { dynamic: 30 } },
  async headers() {
    return [
      // Every response: files are only what they say they are, other sites can't show the app in a
      // frame, and links to other sites (Scryfall, EDHREC, stores) don't tell them the app's address.
      // No script or style Content-Security-Policy: Next.js's inline scripts make one easy to get
      // wrong, and a wrong one breaks the app; frame-ancestors is the only part set.
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
      // The service worker must never be served stale from a cache, or fixes to it would be slow to arrive.
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }, { key: "Service-Worker-Allowed", value: "/" }] },
      // What the phone needs to recognise cards itself (scripts/scan-assets.mjs): the list of files is
      // always asked for afresh; the files sit in a folder named after their contents and never change.
      { source: "/scan-data/manifest.json", headers: [{ key: "Cache-Control", value: "no-cache" }] },
      { source: "/scan-data/:version/:path+", headers: [{ key: "Cache-Control", value: "private, max-age=31536000, immutable" }] },
      // The server's own data files (src/lib/data-files.ts), named by their contents.
      { source: "/server-data/:version/:path+", headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] },
    ];
  },
  images: {
    // Scryfall already serves sized JPGs from a CDN; load them directly rather than re-processing.
    unoptimized: true,
    remotePatterns: [{ protocol: "https", hostname: "cards.scryfall.io" }],
  },
};

export default nextConfig;
