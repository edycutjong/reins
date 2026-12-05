// public/replay/sat-tsla-closed.json ← the hero refusal replayed through the SAME core on the 47 real Phoenix responses
// captured Sat 5 Dec 2026 while TSLA's market was shut (test/fixtures/phoenix/sat-internal-tsla-closed). The page shows
// it, labelled as a replay with its capture time, when no Phoenix market is closed live (weekdays). Nothing is invented:
// re-run this script and the file is reproduced byte for byte (the clock is the capture time).
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeReins, PAGE } from "../test/helpers/reins.mjs";
import { fixtureIndex } from "../test/helpers/fixtures.mjs";
import { stampOf } from "../src/labels.mjs";

const LABEL = "sat-internal-tsla-closed";
const root = join(import.meta.dirname, "..");
const idx = fixtureIndex(LABEL);
const order = { symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 };
const { reins } = makeReins({ label: LABEL });
const r = await reins.plan(order, { client: "page-replay" });
// a replay issues no usable plan: drop the single-use id and the temp journal row
const { plan_id, journalRow, policy, ...raw } = r;
// read times are the capture's, not this re-run's; local fetch timings of a replay mean nothing, so they go
const pin = (v) => (Array.isArray(v) ? v.map(pin) : v && typeof v === "object"
  ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "ms").map(([k, x]) => [k, /^(fetchedAt|factsFetchedAt)$/.test(k) ? idx.capturedAt : pin(x)]))
  : v);
const result = pin(raw);
const out = {
  replay: true,
  recordedAt: idx.capturedAt,
  fixture: `test/fixtures/phoenix/${LABEL}`,
  responses: Object.keys(idx.files).length,
  order,
  result: { ...result, stamp: stampOf(r) },
  policyApplied: PAGE,
};
mkdirSync(join(root, "public", "replay"), { recursive: true });
writeFileSync(join(root, "public", "replay", `${LABEL}.json`), JSON.stringify(out, null, 1) + "\n");
console.log(`replay: ${out.result.stamp} · ${out.responses} responses captured ${out.recordedAt}`);
