// Latency of the live page's endpoints, measured from wherever this runs (the vantage is recorded).
//   node scripts/bench.mjs <base-url> [plans=20] → evidence/bench.json
// Phoenix's public API allows ~1 request/s per IP, so this measures Reins *with that limit in the path*.
// hero: a unique query string bypasses the CDN so every sample is a real computation on Phoenix data (the page itself,
// served from the CDN, answers faster). plan: two access patterns, below.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";

const base = (process.argv[2] ?? "").replace(/\/$/, "");
const N = Number(process.argv[3] ?? 20);
if (!base) { console.error("usage: node scripts/bench.mjs <base-url> [plans]"); process.exit(1); }
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [Math.round(performance.now() - t), r]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stat = (name, xs, extra = {}) => ({ name, n: xs.length, p50_ms: q(xs, 0.5), p95_ms: q(xs, 0.95), max_ms: Math.max(...xs), ...extra });

const out = { base, measuredAt: new Date().toISOString(), vantage: `${hostname()} (client side; includes network to the edge)`, results: [] };
const heroMs = [], heroCdn = [], bad = [];
// 25 s apart: Phoenix's per-IP budget refills between samples, i.e. the first visitor after a quiet spell (a CDN miss)
for (let i = 0; i < 4; i++) {
  const [ms, r] = await timed(() => fetch(`${base}/api/hero?bench=${Date.now()}${i}`));
  if (r.status !== 200) bad.push(`hero ${r.status}`); else heroMs.push(ms);
  await sleep(25000);
}
for (let i = 0; i < 5; i++) { const [ms, r] = await timed(() => fetch(`${base}/api/hero`)); if (r.status !== 200) bad.push(`hero-cdn ${r.status}`); else heroCdn.push(ms); }
// A visitor changing the leverage on one market (Phoenix facts are cached for 10 s, liquidation is computed locally)…
const same = [];
for (let i = 0; i < N; i++) {
  const [ms, r] = await timed(() => fetch(`${base}/api/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ symbol: "SOL", side: "long", notionalUsd: 100 + i * 9, leverage: 2 + (i % 8) }) }));
  if (r.status !== 200) bad.push(`plan-same ${r.status}`); else same.push(ms);
  await sleep(1200);
}
// …and one trying a new market every 3 s (each new market costs ~7 Phoenix calls against its ~1 request/s public limit).
const explore = [];
for (const [i, symbol] of ["ETH", "TSLA", "NVDA", "GOLD", "XRP", "AAPL"].entries()) {
  const [ms, r] = await timed(() => fetch(`${base}/api/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ symbol, side: "long", notionalUsd: 200 + i, leverage: 3 }) }));
  if (r.status !== 200) bad.push(`plan-explore ${r.status}`); else explore.push(ms);
  await sleep(3000);
}
if (heroMs.length) out.results.push(stat("GET /api/hero (CDN bypassed, 25 s apart: a real computation after a quiet spell)", heroMs));
if (heroCdn.length) out.results.push(stat("GET /api/hero (as the page loads it: CDN-cached copy)", heroCdn));
if (same.length) out.results.push(stat("POST /api/plan (same market, leverage/size edits 1.2 s apart)", same));
if (explore.length) out.results.push(stat("POST /api/plan (a new market every 3 s)", explore));
out.failures = bad;
writeFileSync(join(import.meta.dirname, "..", "evidence", "bench.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 1));
