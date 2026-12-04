// Serve captured REAL Phoenix responses at the HTTP edge (the only place tests mock). `override` replaces one
// path's body with a DERIVED edit of a captured response (named in the test, never shown on a judged surface).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPhoenixRest } from "../../src/phoenix/rest.mjs";

const ROOT = join(import.meta.dirname, "..", "fixtures", "phoenix");
export const fixtureIndex = (label) => JSON.parse(readFileSync(join(ROOT, label, "index.json"), "utf8"));
export const fixtureBody = (label, path) => JSON.parse(readFileSync(join(ROOT, label, fixtureIndex(label).files[path].file), "utf8")).body;

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

export const fixtureFetch = (label, { override = {}, fail = {} } = {}) => {
  const index = fixtureIndex(label);
  const calls = [];
  const f = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init?.method ?? "GET" });
    if (fail[path]) return reply(fail[path], { error: "derived failure" });
    if (override[path]) { const o = override[path]; return reply(o.status ?? 200, typeof o.body === "function" ? o.body(fixtureBody(label, path)) : o.body); }
    const hit = index.files[path];
    if (!hit) return reply(404, { error: "not_captured", message: `no fixture for ${path} in ${label}` });
    const fx = JSON.parse(readFileSync(join(ROOT, label, hit.file), "utf8"));
    return reply(fx.status, fx.body);
  };
  f.calls = calls;
  return f;
};

export const fixturePx = (label, opts) => {
  const fetchImpl = fixtureFetch(label, opts);
  const px = createPhoenixRest({ base: "https://perp-api.phoenix.trade", fetchImpl, minIntervalMs: 0, retries: 0, retries429: 0 });
  px.calls = fetchImpl.calls;
  return px;
};
export const capturedAt = (label) => new Date(fixtureIndex(label).capturedAt);
