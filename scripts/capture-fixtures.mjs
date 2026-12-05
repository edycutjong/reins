// Capture a timestamped set of REAL Phoenix mainnet responses for deterministic tests and evals.
// Usage: node scripts/capture-fixtures.mjs <label>   → test/fixtures/phoenix/<label>/*.json + index.json
// Each file keeps the request path, HTTP status, fetchedAt and the raw body, so the test stub serves the
// exact bytes Phoenix returned (tests mock at the HTTP edge only). Phoenix's own 4xx answers (e.g. a
// crypto market with no calendar → 404 market_calendar_not_configured) are captured too: they are facts.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PHOENIX_API, createPhoenixRest } from "../src/phoenix/rest.mjs";

const px = createPhoenixRest(); // token bucket under the measured limit (evidence/phoenix-rate-limit.json)

const label = process.argv[2];
if (!label || !/^[a-z0-9-]+$/.test(label)) {
  console.error("usage: node scripts/capture-fixtures.mjs <label>   (lowercase, digits, hyphens)");
  process.exit(1);
}
const SYMBOLS = (process.env.SYMBOLS ?? "SOL,BTC,ETH,TSLA,NVDA,AAPL,GOLD,EURUSD").split(",");
const PER_SYMBOL = (s) => [
  `/v1/view/exchange/market/${s}`,
  `/v1/market/${s}/next-market-calendar-transition`,
  `/v1/funding/${s}/rates`,
  `/v1/view/orderbook/${s}`,
  `/v1/market/${s}/mark-price`,
];
const paths = [
  "/v1/view/exchange/status",
  "/v1/view/exchange/markets",
  "/v1/markets/stats/latest",
  ...["TSLA", "NVDA", "AAPL", "GOLD"].map((s) => `/v1/market/${s}/market-calendar`),
  ...SYMBOLS.flatMap(PER_SYMBOL),
];

export const slug = (path) => path.replace(/^\/+/, "").replace(/[^A-Za-z0-9]+/g, "_");

const dir = join(import.meta.dirname, "..", "test", "fixtures", "phoenix", label);
mkdirSync(dir, { recursive: true });
const index = { label, base: PHOENIX_API, capturedAt: new Date().toISOString(), files: {} };
for (const path of paths) {
  let r;
  try {
    r = await px.get(path);
  } catch (e) {
    if (!e.meta) throw e; // network failure: no fixture is better than a fake one
    r = { ...e.meta, body: e.body };
  }
  if (r.status === 429) throw new Error(`429 on ${path} even after waiting; re-run later`);
  const file = `${slug(path)}.json`;
  writeFileSync(join(dir, file), JSON.stringify({ path, status: r.status, fetchedAt: r.fetchedAt, body: r.body }, null, 1) + "\n");
  index.files[path] = { file, status: r.status, fetchedAt: r.fetchedAt };
  console.log(`${r.status} ${path}`);
}
writeFileSync(join(dir, "index.json"), JSON.stringify(index, null, 1) + "\n");
console.log(`captured ${paths.length} responses → ${dir}`);
