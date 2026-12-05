// Measure Phoenix REST's rate limit from this machine: a burst of back-to-back GETs, then a paced run.
// Writes evidence/phoenix-rate-limit.json (status of every request + any retry-after header). Read-only, keyless.
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PHOENIX_API } from "../src/phoenix/rest.mjs";

const PATH = "/v1/market/SOL/mark-price";
const hit = async () => { const t = Date.now(); const r = await fetch(PHOENIX_API + PATH); await r.text(); return { status: r.status, retryAfter: r.headers.get("retry-after"), ms: Date.now() - t, at: new Date(t).toISOString() }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const burst = [];
for (let i = 0; i < 45; i++) burst.push(await hit());
await sleep(4000);
const paced = [];
for (let i = 0; i < 15; i++) { paced.push(await hit()); await sleep(340); }
const count = (xs, s) => xs.filter((x) => x.status === s).length;
const out = {
  measuredAt: new Date().toISOString(), endpoint: PHOENIX_API + PATH,
  burst: { requests: burst.length, ok: count(burst, 200), tooMany: count(burst, 429), firstTooManyAt: burst.findIndex((x) => x.status === 429) + 1 || null, retryAfter: [...new Set(burst.map((x) => x.retryAfter).filter(Boolean))], rows: burst },
  pacedEvery340ms: { requests: paced.length, ok: count(paced, 200), tooMany: count(paced, 429), rows: paced },
};
const file = join(import.meta.dirname, "..", "evidence", "phoenix-rate-limit.json");
let prev = null; try { prev = JSON.parse(readFileSync(file, "utf8")); } catch { /* first run */ }
const runs = [...(prev?.runs ?? (prev ? [prev] : [])), out];
writeFileSync(file, JSON.stringify({ note: "every run is kept; read them together", runs }, null, 1) + "\n");
console.log(`burst: ${out.burst.ok}/${out.burst.requests} ok, first 429 at request #${out.burst.firstTooManyAt}, retry-after ${out.burst.retryAfter.join(",") || "–"} · paced 340 ms: ${out.pacedEvery340ms.ok}/${out.pacedEvery340ms.requests} ok`);
