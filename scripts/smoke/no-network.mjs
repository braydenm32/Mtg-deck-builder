/*
 * Loaded into the server by scripts/smoke-pages.mts (NODE_OPTIONS=--import): refuses every call to
 * another site, so the smoke test never depends on Scryfall, EDHREC, MTGJSON or the exchange rate,
 * and a page that can't cope without them fails every time rather than now and then. Each refused
 * call is logged as "[smoke:no-network] <address>". Calls to this machine go through.
 */
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const local = (host) => host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
const note = (where) => process.stderr.write(`[smoke:no-network] ${where}\n`);

const realFetch = globalThis.fetch;
globalThis.fetch = async function fetch(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  if (local(url.hostname)) return realFetch(input, init);
  note(`${url.origin}${url.pathname}`);
  throw new TypeError("fetch failed (the smoke test allows no outside network)");
};

for (const mod of [http, https]) {
  for (const name of ["request", "get"]) {
    const real = mod[name];
    mod[name] = function (...args) {
      const first = args[0];
      const host = typeof first === "string" || first instanceof URL ? new URL(String(first)).hostname : (first?.hostname ?? first?.host ?? "localhost");
      if (local(String(host).replace(/:\d+$/, ""))) return real.apply(this, args);
      note(`${mod === https ? "https" : "http"}://${host}`);
      throw new Error("the smoke test allows no outside network");
    };
  }
}
// Code that imported `request` by name sees the replacements too.
syncBuiltinESMExports();
