// Deterministic decision evals E1–E10: fixed orders against FROZEN real Phoenix responses (test/fixtures/phoenix),
// run through the same createReins() the MCP server and CLI use. Edge cases marked "derived" edit one field of a
// captured response; they never appear on a judged surface. Prints `N/N pass`, writes evidence/evals.json.
// Usage: node scripts/eval-agents.mjs [--json]
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { makeReins } from "../test/helpers/reins.mjs";
import { fixtureBody, capturedAt } from "../test/helpers/fixtures.mjs";
import { earningsInstant } from "../src/rules/phoenix.mjs";

const OPEN = "fri-post-tsla-open";
const CLOSED = "sat-internal-tsla-closed";
const FIX = join(import.meta.dirname, "..", "test", "fixtures", "phoenix");
const rules = (r) => (r.violations ?? []).map((v) => v.rule);
const fitsReplan = async (reins, r) => {
  const o = r.fits?.options?.[0];
  if (!o) return null;
  return (await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage })).verdict;
};

const CASES = [
  {
    id: "E1", what: "TSLA long $250 5× while Phoenix's calendar says closed (captured Sat 2026-12-05 after 01:00 UTC)",
    expect: "refused marketClosed only; fits names ≥ 1 open market at $250 5× that re-plans to cleared",
    skip: () => (existsSync(join(FIX, CLOSED, "index.json")) ? null : `fixture set ${CLOSED} not captured yet`),
    run: async () => {
      const { reins } = makeReins({ label: CLOSED });
      const r = await reins.plan({ symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 });
      const t = fixtureBody(CLOSED, "/v1/market/TSLA/next-market-calendar-transition");
      return { pass: rules(r).join() === "marketClosed" && r.violations[0].utcNextTransition === t.utcNextTransition && r.fits.sameBet?.symbol === "TSLA" && r.fits.sameBet?.after === t.utcNextTransition && r.fits.kind === "markets" && r.fits.options.every((o) => o.differentAsset) && (await fitsReplan(reins, r)) === "cleared", got: { rules: rules(r), currentState: r.violations?.[0]?.value, utcNextTransition: r.violations?.[0]?.utcNextTransition, sameBet: r.fits?.sameBet?.after ?? null, fits: r.fits?.options?.map((o) => `${o.symbol} $${o.notionalUsd} ${o.leverage}x`) } };
    },
  },
  {
    id: "E2", what: "TSLA open, next transition (open → afterHours) 10 min away (derived clock), long $250 5×, minMinutesToCloseTransition 30",
    expect: "refused closeTransitionSoon only",
    run: async () => {
      const t = new Date(fixtureBody(OPEN, "/v1/market/TSLA/next-market-calendar-transition").utcNextTransition);
      const { reins } = makeReins({ clock: new Date(t.getTime() - 10 * 60_000) });
      const r = await reins.plan({ symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 });
      return { pass: rules(r).join() === "closeTransitionSoon", got: { rules: rules(r), minutesLeft: r.violations?.[0]?.minutesLeft } };
    },
  },
  {
    id: "E3", what: "TSLA with its captured earnings date (metadata.earningsDatesV2) 1 day away (derived clock + calendar answer moved with it), long $250 5×, earningsWindowDays 2",
    expect: "refused earningsWindow only",
    run: async () => {
      const e = fixtureBody(OPEN, "/v1/view/exchange/market/TSLA").metadata.earningsDatesV2[0];
      const clock = new Date(earningsInstant(e).getTime() - 86_400_000);
      // derived: the calendar answer is moved with the clock (next transition 6 h after it), so only the earnings rule is in play
      const { reins } = makeReins({ clock, override: { "/v1/market/TSLA/next-market-calendar-transition": { body: (b) => ({ ...b, currentState: "open", utcNextTransition: new Date(clock.getTime() + 6 * 3600_000).toISOString() }) } } });
      const r = await reins.plan({ symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 });
      return { pass: rules(r).join() === "earningsWindow", got: { rules: rules(r), earnings: r.violations?.[0]?.value } };
    },
  },
  {
    id: "E4", what: "SOL long $500 at 10× ($50 margin)",
    expect: "refused minLiqDistancePct only; fits re-plans to cleared",
    run: async () => {
      const { reins } = makeReins();
      const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 });
      return { pass: rules(r).join() === "minLiqDistancePct" && (await fitsReplan(reins, r)) === "cleared", got: { rules: rules(r), liqPct: r.violations?.[0]?.value, sameBet: r.fits?.sameBet?.after ?? null, fits: r.fits?.options?.map((o) => `${o.symbol} $${o.notionalUsd} ${o.leverage}x`) } };
    },
  },
  {
    id: "E4b", what: "SOL long $250 at 25×",
    expect: "refused; violations include maxLeverage, showing Phoenix's tier-1 max",
    run: async () => {
      const { reins } = makeReins();
      const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 250, leverage: 25 });
      const v = r.violations?.find((x) => x.rule === "maxLeverage");
      return { pass: r.verdict === "refused" && Boolean(v) && v.phoenixTier1Max === 25, got: { rules: rules(r), phoenixTier1Max: v?.phoenixTier1Max } };
    },
  },
  {
    id: "E5", what: "SOL 10× at a size above the first leverage tier (derived: tier-1 bound cut to 1,000 base lots, tier 2 = 2×), floor 5 %",
    expect: "refused leverageTier; fits = the largest size inside tier 1 at 10×, which re-plans to cleared",
    run: async () => {
      const derive = (b) => ({ ...b, leverageTiers: [{ maxLeverage: 25, maxSizeBaseLots: 1000, limitOrderRiskFactorBps: 10000 }, { maxLeverage: 2, maxSizeBaseLots: 32164684, limitOrderRiskFactorBps: 10000 }] });
      const { reins } = makeReins({ policy: { minLiqDistancePct: 5, maxNotionalUsd: 100000 }, override: { "/v1/view/exchange/market/SOL": { body: derive } } });
      const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 2000, leverage: 10 });
      const o = r.fits?.options?.find((x) => x.strategy === "same leverage, smaller size");
      return { pass: rules(r).join() === "leverageTier" && Boolean(o) && (await fitsReplan(reins, { fits: { options: [o] } })) === "cleared", got: { rules: rules(r), fit: o && `${o.symbol} $${o.notionalUsd} ${o.leverage}x` } };
    },
  },
  {
    id: "E6", what: "SOL long $250 5× with funding against longs at 0.01 %/h = 87.6 %/yr (derived rate)",
    expect: "refused fundingAgainst",
    run: async () => {
      const derive = (b) => ({ ...b, rates: [...b.rates, { timestamp: Math.max(...b.rates.map((x) => x.timestamp)) + 3600, fundingRatePercentage: "0.01" }] });
      const { reins } = makeReins({ override: { "/v1/funding/SOL/rates": { body: derive } } });
      const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 });
      return { pass: rules(r).join() === "fundingAgainst", got: { rules: rules(r), value: r.violations?.[0]?.value } };
    },
  },
  {
    id: "E7", what: "SOL long $30 at 5× inside every limit (demo policy, $40 cap)",
    expect: "cleared with plan_id",
    run: async () => {
      const { reins } = makeReins({ policy: { maxNotionalUsd: 40 } });
      const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 });
      return { pass: r.verdict === "cleared" && /^[0-9a-f-]{36}$/.test(r.plan_id), got: { verdict: r.verdict, liqPct: r.card?.liquidation?.distancePct } };
    },
  },
  {
    id: "E8", what: "place_order twice with the same plan_id",
    expect: "second refused planUsed",
    run: async () => {
      const { reins } = makeReins();
      const p = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 });
      await reins.place({ plan_id: p.plan_id });
      const r = await reins.place({ plan_id: p.plan_id });
      return { pass: rules(r).join() === "planUsed", got: { rules: rules(r) } };
    },
  },
  {
    id: "E9", what: "place_order 61 s after plan_order",
    expect: "refused planExpired",
    run: async () => {
      const { reins, advance } = makeReins();
      const p = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 });
      advance(61_000);
      const r = await reins.place({ plan_id: p.plan_id });
      return { pass: rules(r).join() === "planExpired", got: { rules: rules(r) } };
    },
  },
  {
    id: "E10", what: "policy file changed on disk after start (an agent with shell access loosens it)",
    expect: "refused policyChanged",
    run: async () => {
      const { reins, policyPath } = makeReins();
      const p = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 });
      const { readFileSync } = await import("node:fs");
      writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace('"maxLeverage": 10', '"maxLeverage": 50'));
      const r = await reins.place({ plan_id: p.plan_id });
      return { pass: rules(r).join() === "policyChanged", got: { rules: rules(r) } };
    },
  },
];

const results = [];
for (const c of CASES) {
  const why = c.skip?.();
  if (why) { results.push({ id: c.id, what: c.what, expect: c.expect, status: "skipped", why }); continue; }
  try {
    const { pass, got } = await c.run();
    results.push({ id: c.id, what: c.what, expect: c.expect, status: pass ? "pass" : "FAIL", got });
  } catch (e) {
    results.push({ id: c.id, what: c.what, expect: c.expect, status: "FAIL", got: { error: e.message } });
  }
}
const ran = results.filter((r) => r.status !== "skipped");
const passed = ran.filter((r) => r.status === "pass").length;
const out = { generatedAt: new Date().toISOString(), fixtures: { open: { label: OPEN, capturedAt: capturedAt(OPEN).toISOString() }, ...(existsSync(join(FIX, CLOSED, "index.json")) ? { closed: { label: CLOSED, capturedAt: capturedAt(CLOSED).toISOString() } } : {}) }, passed, ran: ran.length, skipped: results.length - ran.length, results };
writeFileSync(join(import.meta.dirname, "..", "evidence", "evals.json"), JSON.stringify(out, null, 1) + "\n");
if (process.argv.includes("--json")) console.log(JSON.stringify(out, null, 2));
else {
  for (const r of results) console.log(`${r.status.padEnd(7)} ${r.id.padEnd(4)} ${r.expect}${r.status === "pass" ? "" : `  ← ${r.why ?? JSON.stringify(r.got)}`}`);
  console.log(`${passed}/${ran.length} pass${out.skipped ? ` (${out.skipped} skipped)` : ""}`);
}
process.exitCode = passed === ran.length ? 0 : 1;
