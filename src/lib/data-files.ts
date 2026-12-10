import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/*
 * The big data files the server reads: the vibes artwork index (vibe-data/art-vibes.bin), CLIP's
 * text model (vibe-data/clip-*) and the scanner's art network and picture index (scanner-data/).
 *
 * Here (dev, `npm start`, a standalone server) they're read from disk. On Vercel they are NOT
 * packed into the functions: every deployment keeps a copy of every function, and with these
 * files inside them the free plan's 10 GB of function storage filled in a day. Instead
 * scripts/server-data.mjs puts them in public/server-data/<content hash>/ as plain static files,
 * next.config.ts passes their hashes in as SERVER_DATA_FILES, and the first request that needs one
 * fetches it (from this deployment, then the production address, then the exact commit on GitHub),
 * checks its hash, and keeps it in memory and in /tmp for the rest of the instance's life.
 */

type Manifest = Record<string, string>; // repo path -> sha256 hex

function manifest(): Manifest {
  try {
    return JSON.parse(process.env.SERVER_DATA_FILES || "{}") as Manifest;
  } catch {
    return {};
  }
}

/** The static address of a data file (served from public/), named by its contents so it never changes. */
export const staticPath = (rel: string, sha: string) => `/server-data/${sha.slice(0, 16)}/${path.basename(rel)}`;

/** Vercel's system variables, from the running function or else as they were at build time. */
function vercelEnv(): Record<string, string | undefined> {
  let built: Record<string, string> = {};
  try {
    built = JSON.parse(process.env.SERVER_DATA_FROM || "{}");
  } catch {
    // none
  }
  const env = process.env;
  return {
    ...built,
    ...Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith("VERCEL_") && v)),
    SERVER_DATA_BASE_URL: env.SERVER_DATA_BASE_URL,
  };
}

function sources(rel: string, sha: string): { url: string; headers?: Record<string, string> }[] {
  const env = vercelEnv();
  const out: { url: string; headers?: Record<string, string> }[] = [];
  const at = staticPath(rel, sha);
  // This very deployment, when its address isn't behind Vercel's login (previews usually are,
  // unless "Protection Bypass for Automation" is on, which sets this secret).
  if (env.VERCEL_URL && env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    out.push({ url: `https://${env.VERCEL_URL}${at}`, headers: { "x-vercel-protection-bypass": env.VERCEL_AUTOMATION_BYPASS_SECRET } });
  }
  // The production address: the same file whenever production has the same contents (they rarely change).
  if (env.VERCEL_PROJECT_PRODUCTION_URL) out.push({ url: `https://${env.VERCEL_PROJECT_PRODUCTION_URL}${at}` });
  if (env.VERCEL_URL && !env.VERCEL_AUTOMATION_BYPASS_SECRET) out.push({ url: `https://${env.VERCEL_URL}${at}` });
  // The exact commit this deployment was built from (the repository is public).
  if (env.VERCEL_GIT_REPO_OWNER && env.VERCEL_GIT_REPO_SLUG && env.VERCEL_GIT_COMMIT_SHA) {
    out.push({ url: `https://raw.githubusercontent.com/${env.VERCEL_GIT_REPO_OWNER}/${env.VERCEL_GIT_REPO_SLUG}/${env.VERCEL_GIT_COMMIT_SHA}/${rel}` });
  }
  if (env.SERVER_DATA_BASE_URL) out.unshift({ url: `${env.SERVER_DATA_BASE_URL.replace(/\/$/, "")}${at}` });
  return out;
}

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

async function download(rel: string, sha: string): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), "server-data", sha);
  try {
    const b = fs.readFileSync(tmp);
    if (sha256(b) === sha) return b;
  } catch {
    // not kept yet
  }
  const tried: string[] = [];
  for (const s of sources(rel, sha)) {
    try {
      const res = await fetch(s.url, { headers: s.headers, cache: "no-store", signal: AbortSignal.timeout(60_000) });
      if (!res.ok) {
        tried.push(`${s.url} (${res.status})`);
        continue;
      }
      const b = Buffer.from(await res.arrayBuffer());
      if (sha256(b) !== sha) {
        tried.push(`${s.url} (different file)`);
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(tmp), { recursive: true });
        fs.writeFileSync(tmp, b);
      } catch {
        // /tmp full or read-only: memory is enough
      }
      return b;
    } catch (e) {
      tried.push(`${s.url} (${e instanceof Error ? e.message : e})`);
    }
  }
  throw new Error(`Couldn't fetch ${rel}: ${tried.join("; ") || "nowhere to fetch it from"}`);
}

const pending = new Map<string, Promise<Buffer>>();

/**
 * A data file's bytes, by its path in the repository ("vibe-data/art-vibes.bin"). Throws when it's
 * neither on disk nor fetchable; a failed fetch is tried again on the next call.
 */
export function dataFile(rel: string): Promise<Buffer> {
  const local = path.join(process.cwd(), rel);
  if (fs.existsSync(local)) return fs.promises.readFile(local);
  const sha = manifest()[rel];
  if (!sha) return Promise.reject(new Error(`${rel} is missing`));
  let p = pending.get(rel);
  if (!p) {
    p = download(rel, sha);
    pending.set(rel, p);
    p.catch(() => pending.delete(rel));
  }
  return p;
}
