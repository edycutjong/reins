// Regression tests for the P1b loop-QA round-3 findings (each names the finding it pins).
import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeReins } from "./helpers/reins.mjs";
import { accountGrossUsd } from "../src/phoenix/position.mjs";
import { totalBudgetViolation } from "../src/tierb.mjs";

const SOL30 = { symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 };
const TB = () => ({ enabled: true, tier: "B", maxUsd: 40 });
const rules = (r) => (r.violations ?? []).map((v) => v.rule);
const okExecutor = async () => ({ build: async ({ a }) => ({ request: {}, instructions: [], programs: [], estimatedLiquidationPriceUsd: a.liq.priceUsd }), send: async () => ({ signature: "5".repeat(87), slot: 1, txStatus: "confirmed", err: null }) });

describe("R3-M1 a garbled Phoenix number never reaches a comparison (no NaN pass)", () => {
  it("a non-numeric orderbook level → no verdict (reins-unavailable), not a cleared plan with NaN bps", async () => {
    // derived: one ask size replaced with a string
    const { reins } = makeReins({ override: { "/v1/view/orderbook/SOL": { body: (b) => ({ ...b, asks: [[b.asks[0][0], "n/a"], ...b.asks.slice(1)] }) } } });
    const r = await reins.plan(SOL30);
    expect(r).toMatchObject({ verdict: "refused", refused_by: "reins-unavailable", violations: [{ rule: "phoenixUnavailable", source: "/v1/view/orderbook/SOL" }] });
  });
  it("a non-numeric leverage tier bound → no verdict", async () => {
    // derived: tier-1 maxLeverage replaced with a string
    const { reins } = makeReins({ override: { "/v1/view/exchange/market/SOL": { body: (b) => ({ ...b, leverageTiers: [{ ...b.leverageTiers[0], maxLeverage: "high" }, ...b.leverageTiers.slice(1)] }) } } });
    const r = await reins.plan(SOL30);
    expect(r).toMatchObject({ verdict: "refused", refused_by: "reins-unavailable" });
    expect(r.violations[0].detail).toMatch(/leverageTiers/);
  });
  it("a non-numeric open-interest cap → openInterestUnknown, never a silent pass", async () => {
    // derived: openInterestCapBaseLots replaced with a string
    const { reins } = makeReins({ override: { "/v1/view/exchange/market/SOL": { body: (b) => ({ ...b, openInterestCapBaseLots: "unlimited" }) } } });
    const r = await reins.plan(SOL30);
    expect(rules(r)).toEqual(["openInterestUnknown"]);
  });
});

describe("R3-M2 the Tier B budget is a TOTAL across every market", () => {
  it("values every open position at Phoenix's marks; a position it cannot price fails closed", () => {
    const body = { snapshot: { subaccounts: [{ positions: [{ symbol: "SOL", basePositionLots: "100" }] }, { positions: [{ symbol: "BTC", basePositionLots: "-2" }, { symbol: "ETH", basePositionLots: "0" }] }] } };
    const facts = { baseLotsDecimals: 2, markPriceUsd: 10 };
    const markets = [{ symbol: "BTC", baseLotsDecimals: 4 }];
    const stats = [{ symbol: "BTC", mark_price: 50_000 }];
    // SOL 100 lots / 1e2 × $10 = $10; BTC |−2| / 1e4 × $50,000 = $10; ETH flat
    expect(accountGrossUsd(body, "SOL", facts, { markets, stats })).toBeCloseTo(20, 9);
    expect(() => accountGrossUsd(body, "SOL", facts, { markets, stats: [] })).toThrow(/cannot value the open BTC position/);
  });
  it("an order that fits the per-market cap but not the total budget is refused tierBBudget; unknown total refuses too", async () => {
    // $25 open in OTHER markets, $30 order, $40 budget, per-market cap $40 → over the total
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: okExecutor, existingPositionUsd: async () => ({ longUsd: 0, shortUsd: 0, accountUsd: 25 }) });
    const r = await reins.plan(SOL30);
    expect(rules(r)).toEqual(["tierBBudget"]);
    expect(r.violations[0].detail).toMatch(/room left: \$15/);
    expect(totalBudgetViolation({ enabled: true, maxUsd: 40 }, { longUsd: 0, shortUsd: 0 }, SOL30)).toMatchObject({ rule: "tierBBudget", value: null });
    expect(totalBudgetViolation({ enabled: false }, {}, SOL30)).toBeNull();
  });
  it("inside the total budget, the same order clears and sends", async () => {
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: okExecutor, existingPositionUsd: async () => ({ longUsd: 0, shortUsd: 0, accountUsd: 10 }) });
    const r = await reins.place({ plan_id: (await reins.plan(SOL30)).plan_id });
    expect(r).toMatchObject({ verdict: "placed", tier: "B" });
  });
});

describe("R3 lows", () => {
  it("a policy edit that is later reverted keeps refusing until restart (latched)", async () => {
    const { reins, policyPath } = makeReins();
    const original = readFileSync(policyPath, "utf8");
    const p = await reins.plan(SOL30);
    writeFileSync(policyPath, original.replace('"maxLeverage": 10', '"maxLeverage": 50'));
    expect(rules(await reins.plan(SOL30))).toEqual(["policyChanged"]);
    writeFileSync(policyPath, original);
    expect(rules(await reins.place({ plan_id: p.plan_id }))).toEqual(["policyChanged"]);
    expect(rules(await reins.plan(SOL30))).toEqual(["policyChanged"]);
  });
  it("`reins plan SOL long 100 --lev` without a value is a usage error, not a 1× plan", async () => {
    const run = promisify(execFile);
    const e = await run(process.execPath, [join(import.meta.dirname, "..", "src", "cli.mjs"), "plan", "SOL", "long", "100", "--lev"], { env: { ...process.env, REINS_HOME: "/nonexistent-reins-home" } }).catch((x) => x);
    expect(e.code).toBe(1);
  }, 30_000);
});
