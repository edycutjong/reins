// Property-based: random orders × random policies on two captured REAL Phoenix states (fast-check, fixed seed).
// Invariant 1 (soundness): an order Reins clears never breaks a numeric limit of the policy it was checked against.
// Invariant 2 (monotonic): tightening a policy never turns a refusal into a clearance.
// Invariant 3 (determinism): the same facts, order and policy always give the same verdict.
import { describe, it, expect, beforeAll } from "vitest";
import fc from "fast-check";
import { assess } from "../src/phoenix/facts.mjs";
import { evaluate } from "../src/rules/phoenix.mjs";
import { factsOf, pagePolicy, OPEN } from "./helpers/facts.mjs";
import { capturedAt } from "./helpers/fixtures.mjs";

const SYMBOLS = ["SOL", "BTC", "ETH", "TSLA", "GOLD", "NVDA", "AAPL", "EURUSD"];
const STATES = [OPEN, "sat-internal-tsla-closed"];
export const RUNS = 5000; // per property; ×3 properties = 15,000 generated cases
const SEED = 20261205;
const facts = {};
beforeAll(async () => {
  for (const st of STATES) for (const s of SYMBOLS) facts[`${st}:${s}`] = await factsOf(s, { label: st });
});

const order = fc.record({
  key: fc.constantFrom(...STATES.flatMap((st) => SYMBOLS.map((s) => `${st}:${s}`))),
  side: fc.constantFrom("long", "short"),
  // weighted toward the orders an agent really sends, with a tail far past every limit
  notionalUsd: fc.oneof({ arbitrary: fc.double({ min: 5, max: 1_500, noNaN: true }), weight: 4 }, { arbitrary: fc.double({ min: 1, max: 20_000, noNaN: true }), weight: 1 }),
  leverage: fc.oneof({ arbitrary: fc.integer({ min: 1, max: 12 }), weight: 4 }, { arbitrary: fc.integer({ min: 1, max: 50 }), weight: 1 }),
  existing: fc.constantFrom(0, 0, 0, 100, 900),
  ordersToday: fc.oneof({ arbitrary: fc.integer({ min: 0, max: 5 }), weight: 4 }, { arbitrary: fc.integer({ min: 0, max: 40 }), weight: 1 }),
});
const policy = fc.record({
  maxLeverage: fc.integer({ min: 1, max: 50 }),
  maxNotionalUsd: fc.integer({ min: 10, max: 20_000 }),
  minLiqDistancePct: fc.oneof({ arbitrary: fc.integer({ min: 0, max: 20 }), weight: 3 }, { arbitrary: fc.integer({ min: 0, max: 60 }), weight: 1 }),
  maxSlippageBps: fc.oneof({ arbitrary: fc.integer({ min: 20, max: 200 }), weight: 3 }, { arbitrary: fc.integer({ min: 0, max: 200 }), weight: 1 }),
  dailyOrderCap: fc.integer({ min: 0, max: 40 }),
  allowCrossMarkets: fc.boolean(),
  blockWhenMarketClosed: fc.boolean(),
  allowedMarkets: fc.oneof({ arbitrary: fc.constant(["*"]), weight: 3 }, { arbitrary: fc.subarray(SYMBOLS, { minLength: 1 }), weight: 1 }),
});

const check = (o, p) => {
  const f = facts[o.key];
  const pol = pagePolicy(p);
  const ord = { symbol: f.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage };
  const a = assess(f, ord, { existingPositionUsd: o.existing });
  const now = capturedAt(o.key.split(":")[0]);
  return { f, pol, ord, a, vs: evaluate({ facts: f, order: ord, a, policy: pol, now, ordersToday: o.ordersToday }) };
};

describe(`property-based (${RUNS} runs per property, seed ${SEED})`, { timeout: 60_000 }, () => { // 5,000 runs each: slow CI runners need more than the 5 s default
  it("a cleared order never breaks a numeric limit", () => {
    let cleared = 0;
    fc.assert(fc.property(order, policy, (o, p) => {
      const { f, pol, ord, a, vs } = check(o, p);
      if (vs.length) return true;
      cleared++;
      expect(ord.leverage).toBeLessThanOrEqual(pol.maxLeverage);
      expect(a.positionAfterUsd).toBeLessThanOrEqual(pol.maxNotionalUsd);
      expect(o.ordersToday).toBeLessThan(pol.dailyOrderCap);
      expect(a.slippage.filled && a.slippage.slippageBps <= pol.maxSlippageBps).toBe(true);
      if (ord.leverage > 1) expect(a.liq.distancePct).toBeGreaterThanOrEqual(pol.minLiqDistancePct);
      expect(pol.allowedMarkets.includes("*") || pol.allowedMarkets.includes(f.symbol)).toBe(true);
      return true;
    }), { numRuns: RUNS, seed: SEED });
    expect(cleared).toBeGreaterThan(RUNS / 10); // the generator really reaches the cleared side (≥ 10 % of cases)
  });

  it("tightening a policy never turns a refusal into a clearance", () => {
    fc.assert(fc.property(order, policy, fc.double({ min: 0.1, max: 1, noNaN: true }), (o, p, k) => {
      const loose = check(o, p).vs.length;
      const tight = check(o, { ...p, maxLeverage: Math.max(1, Math.floor(p.maxLeverage * k)), maxNotionalUsd: Math.max(1, p.maxNotionalUsd * k),
        minLiqDistancePct: Math.min(100, p.minLiqDistancePct / k), maxSlippageBps: p.maxSlippageBps * k, dailyOrderCap: Math.floor(p.dailyOrderCap * k) }).vs.length;
      return !(loose > 0 && tight === 0);
    }), { numRuns: RUNS, seed: SEED });
  });

  it("the same facts, order and policy always give the same verdict", () => {
    fc.assert(fc.property(order, policy, (o, p) => JSON.stringify(check(o, p).vs) === JSON.stringify(check(o, p).vs)), { numRuns: RUNS, seed: SEED });
  });
});
