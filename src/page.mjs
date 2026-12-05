// The keyless page's server side: the SAME core (buildReins, mode "page") behind three JSON endpoints.
// No key is ever loaded, nothing is signed, the journal lives in memory. Tier A only.
//   plan(body)   → Reins verdict for an order the visitor typed (policy overrides allowed, validated by PolicySchema)
//   markets()    → every Phoenix market with its calendar state
//   hero()       → the refusal that is reproducible right now (hero ladder), planned live
import { buildReins } from "./reins.mjs";
import presetJson from "../policies/page.json" with { type: "json" }; // static import so the bundler ships it
import { PolicySchema } from "./policy.mjs";
import { createPhoenixRest } from "./phoenix/rest.mjs";
import { listMarkets } from "./markets.mjs";
import { stampOf } from "./labels.mjs";
import { pickRung } from "./ladder.mjs";

export const MARKETS_CACHE_MS = 10000; // a typed order never uses Phoenix data older than this (spec: ≤ 15 s)

const presetPolicy = () => structuredClone(presetJson);
// A shared page serves many visitors from one process: the per-minute plan limiter is for a single agent, so the page
// gets a higher ceiling and its own per-IP limiter below. Everything else is the bundled preset (policies/page.json).
export const pagePolicy = (overrides = {}) => PolicySchema.parse({ ...presetPolicy(), maxPlansPerMinute: 600, ...overrides });

let px; // one Phoenix client per warm instance: its token bucket and 8 s GET cache are shared by every visitor
export const sharedPx = () => (px ??= createPhoenixRest({ cacheMs: MARKETS_CACHE_MS, maxWaitMs: 9000 }));

const instances = new Map(); // policy JSON → reins (a few distinct policies at most)
const reinsFor = (policy) => {
  const key = JSON.stringify(policy);
  let r = instances.get(key);
  if (!r) {
    if (instances.size > 20) instances.clear();
    r = buildReins({ mode: "page", policy, px: sharedPx() }).reins;
    instances.set(key, r);
  }
  return r;
};

// Best-effort per-IP limiter (per warm instance; the platform has no shared store here, and the page says so in the 429).
const hits = new Map();
export const rateLimit = (ip, limit = 30, now = Date.now()) => {
  const arr = (hits.get(ip) ?? []).filter((t) => t > now - 60_000);
  if (arr.length >= limit) { hits.set(ip, arr); return { ok: false, retryAfterSec: Math.ceil((arr[0] + 60_000 - now) / 1000) }; }
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => t > now - 60_000)) hits.delete(k);
  return { ok: true };
};

const REF = (e) => ({ verdict: "no_verdict", refused_by: "phoenix_unreachable", detail: e.message, endpoint: e.path ?? null, tier: "A", note: "Phoenix did not answer, so Reins gives no verdict. It never serves a cached one." });

export const plan = async (body = {}) => {
  const { policy: over, ...order } = body ?? {};
  let policy;
  try { policy = pagePolicy(over && typeof over === "object" ? over : {}); }
  catch (e) { return { status: 400, body: { verdict: "refused", refused_by: "reins", violations: [{ rule: "badPolicy", detail: e.issues?.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") ?? e.message }], tier: "A" } }; }
  try {
    const r = await reinsFor(policy).plan(order, { client: "page" });
    return { status: 200, body: { ...r, stamp: stampOf(r), policyApplied: policy, customPolicy: Boolean(over && Object.keys(over).length) } };
  } catch (e) {
    return { status: 503, body: REF(e) };
  }
};

export const markets = async () => {
  try {
    const r = await listMarkets(sharedPx());
    return { status: 200, body: { count: r.count, tier: "A", markets: r.markets.map((m) => ({ ...m, source: { fetchedAt: r.source.fetchedAt } })), calendars: r.calendars, source: r.source } };
  } catch (e) { return { status: 503, body: REF(e) }; }
};

export const hero = async () => {
  try {
    const policy = pagePolicy();
    const t0 = Date.now();
    const rung = await pickRung(sharedPx(), policy);
    const t1 = Date.now();
    const r = await reinsFor(policy).plan(rung.order, { client: "page-hero" });
    return { status: 200, body: { rung: rung.rung, label: rung.label, why: rung.why, rung1Returns: rung.rung1Returns, order: rung.order, result: { ...r, stamp: stampOf(r) }, policyApplied: policy, serverMs: { pickRung: t1 - t0, plan: Date.now() - t1 } } };
  } catch (e) { return { status: 503, body: REF(e) }; }
};
