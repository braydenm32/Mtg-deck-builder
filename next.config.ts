import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Native SQLite driver: load it from node_modules at runtime instead of bundling it.
  serverExternalPackages: ["@libsql/client", "libsql", "tesseract.js", "sharp"],
  // Files read at runtime by path rather than imported, which Vercel's bundler can't see on its own:
  // the database migrations (src/db/client.ts), the OCR engine's English data and the scanner's picture
  // index (src/scanner/server.ts).
  outputFileTracingIncludes: {
    // The artwork index for vibes: the builder, deck pages and the Vibes pages all score with it.
    "/**": ["./drizzle/**/*", "./vibe-data/art-vibes.bin"],
    // CLIP's text encoder: only where a vibe is made or reworded.
    "/api/vibes/**": ["./vibe-data/clip-*"],
    "/api/scan": ["./scanner-data/**/*", "./node_modules/@tesseract.js-data/eng/4.0.0_best_int/**/*", "./node_modules/tesseract.js/src/worker-script/**/*", "./node_modules/tesseract.js-core/**/*"],
  },
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" as const } : {}),
  // The service worker must never be served stale from a cache, or fixes to it would be slow to arrive.
  async headers() {
    return [
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }, { key: "Service-Worker-Allowed", value: "/" }] },
      // What the phone needs to recognise cards itself (scripts/scan-assets.mjs): the list of files is
      // always asked for afresh; the files sit in a folder named after their contents and never change.
      { source: "/scan-data/manifest.json", headers: [{ key: "Cache-Control", value: "no-cache" }] },
      { source: "/scan-data/:version/:path+", headers: [{ key: "Cache-Control", value: "private, max-age=31536000, immutable" }] },
    ];
  },
  images: {
    // Scryfall already serves sized JPGs from a CDN; load them directly rather than re-processing.
    unoptimized: true,
    remotePatterns: [{ protocol: "https", hostname: "cards.scryfall.io" }],
  },
};

export default nextConfig;
