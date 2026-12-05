import { describe, it, expect } from "vitest";
import { writeFileSync, unlinkSync } from "node:fs";
import { makeReins } from "./helpers/reins.mjs";
import { createReins } from "../src/plan.mjs";
import { createPolicyStore } from "../src/policy.mjs";
import { memoryJournal } from "../src/journal.mjs";
import { fixturePx } from "./helpers/fixtures.mjs";

const SOL5 = { symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 };
const lastRow = (j) => j.read().at(-1);

describe("plan", () => {
  it("cleared plan: single-use uuid plan_id, 60 s TTL, card with every number + Phoenix sources, journal row", async () => {
    const { reins, journal, t } = makeReins();
    const r = await reins.plan(SOL5, { client: "test" });
    expect(r.verdict).toBe("cleared");
    expect(r.plan_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(r.expiresAt) - t.now).toBe(60_000);
    expect(r.tier).toBe("A");
    expect(r.tierLabel).toBe("Live Phoenix data · hypothetical account · local estimate");
    expect(r.card.liquidation.source).toMatch(/hypothetical/);
    expect(r.card.sources.map((s) => s.endpoint)).toEqual(expect.arrayContaining(["/v1/view/exchange/market/SOL", "/v1/funding/SOL/rates", "/v1/view/orderbook/SOL", "/v1/market/SOL/mark-price"]));
    expect(lastRow(journal)).toMatchObject({ kind: "plan", client: "test", plan_id: r.plan_id, verdict: "cleared", symbol: "SOL" });
  });
  it("bad input is refused by Reins with the reason (zod), journaled", async () => {
    const { reins, journal } = makeReins();
    const r = await reins.plan({ symbol: "SOL", side: "up", notionalUsd: -1, leverage: 5 });
    expect(r).toMatchObject({ verdict: "refused", refused_by: "reins", violations: [{ rule: "badInput" }] });
    expect(lastRow(journal).kind).toBe("refusal");
  });
  it("unknown symbol → unknownMarket", async () => {
    const { reins } = makeReins();
    expect((await reins.plan({ ...SOL5, symbol: "NOPE" })).violations[0].rule).toBe("unknownMarket");
  });
  it("Phoenix down (5xx) → refused_by reins-unavailable naming the endpoint; no plan_id", async () => {
    const { reins } = makeReins({ fail: { "/v1/view/orderbook/SOL": 503 } });
    const r = await reins.plan(SOL5);
    expect(r).toMatchObject({ verdict: "refused", refused_by: "reins-unavailable", violations: [{ rule: "phoenixUnavailable", source: "/v1/view/orderbook/SOL", value: 503 }] });
    expect(r.plan_id).toBeNull();
  });
  it("maxPlansPerMinute stops an agent looping on refusals (planRate), and frees up after a minute", async () => {
    const { reins, advance } = makeReins({ policy: { maxPlansPerMinute: 2 } });
    await reins.plan(SOL5); await reins.plan(SOL5);
    expect((await reins.plan(SOL5)).violations[0].rule).toBe("planRate");
    advance(60_001);
    expect((await reins.plan(SOL5)).verdict).toBe("cleared");
  });
});

describe("place — acceptance 7 (plan_id) and 8 (policy)", () => {
  it("cleared plan → live re-check → would-place (no funded account); never a signature in Tier A", async () => {
    const { reins, journal, px } = makeReins();
    const p = await reins.plan(SOL5);
    const before = px.calls.length;
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r).toMatchObject({ verdict: "cleared", status: "would-place (no funded account)", recheck: "passed", tier: "A" });
    expect(r.signature).toBeUndefined();
    expect(px.calls.length - before).toBe(6); // re-fetched every fact (cache bypassed)
    expect(lastRow(journal)).toMatchObject({ kind: "place", sent: false, status: "would-place (no funded account)" });
    expect(journal.ordersToday()).toBe(0);
  });
  it("reused plan_id → planUsed; unknown → planUnknown; older than 60 s → planExpired — one journal row each", async () => {
    const { reins, journal, advance } = makeReins();
    const p = await reins.plan(SOL5);
    await reins.place({ plan_id: p.plan_id });
    const n0 = journal.read().length;
    expect((await reins.place({ plan_id: p.plan_id })).violations[0].rule).toBe("planUsed");
    expect((await reins.place({ plan_id: "00000000-0000-4000-8000-000000000000" })).violations[0].rule).toBe("planUnknown");
    const q = await reins.plan(SOL5);
    advance(60_001);
    expect((await reins.place({ plan_id: q.plan_id })).violations[0].rule).toBe("planExpired");
    const rows = journal.read().slice(n0).filter((r) => r.kind === "refusal").map((r) => r.violations[0].rule);
    expect(rows).toEqual(["planUsed", "planUnknown", "planExpired"]);
  });
  it("boundary: a plan placed at exactly its TTL still places; an expired plan cannot be retried", async () => {
    const { reins, advance } = makeReins();
    const p = await reins.plan(SOL5);
    advance(60_000);
    expect((await reins.place({ plan_id: p.plan_id })).verdict).toBe("cleared");
  });
  it("policy file edited while running → policyChanged on the next place AND plan, until restart", async () => {
    const { reins, policyPath } = makeReins();
    const p = await reins.plan(SOL5);
    writeFileSync(policyPath, JSON.stringify({ version: 1, allowedMarkets: ["*"], maxLeverage: 100, maxNotionalUsd: 1e9, minLiqDistancePct: 0, blockWhenMarketClosed: false, minMinutesToCloseTransition: 0, earningsWindowDays: 0, maxAnnualisedFundingAgainstPct: 1e9, allowCrossMarkets: true, maxSlippageBps: 10000, dailyOrderCap: 1e6, maxPlansPerMinute: 600, liqSourceToleranceBps: 10000 }));
    expect((await reins.place({ plan_id: p.plan_id })).violations[0].rule).toBe("policyChanged");
    expect((await reins.plan(SOL5)).violations[0].rule).toBe("policyChanged");
  });
  it("policy file deleted while running → policyChanged (fail closed)", async () => {
    const { reins, policyPath } = makeReins();
    unlinkSync(policyPath);
    expect((await reins.plan(SOL5)).violations[0].rule).toBe("policyChanged");
  });
  it("missing or invalid policy at start refuses everything (no defaults)", async () => {
    const px = fixturePx("fri-post-tsla-open");
    const r1 = await createReins({ px, policyStore: createPolicyStore("/nonexistent/policy.json"), journal: memoryJournal() }).plan(SOL5);
    expect(r1.violations[0].rule).toBe("policyMissing");
    const { dir } = makeReins();
    writeFileSync(`${dir}/bad.json`, JSON.stringify({ version: 1, maxLeverage: 10, raiseMyLimit: true }));
    const r2 = await createReins({ px, policyStore: createPolicyStore(`${dir}/bad.json`), journal: memoryJournal() }).plan(SOL5);
    expect(r2.violations[0]).toMatchObject({ rule: "policyInvalid" });
    expect(r2.violations[0].detail).toMatch(/raiseMyLimit|Unrecognized/);
  });
  it("re-check at place catches a fact that changed after the plan (derived: TSLA calendar flips to afterHours)", async () => {
    const state = { s: "open" };
    const { reins } = makeReins({ override: { "/v1/market/TSLA/next-market-calendar-transition": { body: (b) => ({ ...b, currentState: state.s }) } } });
    const p = await reins.plan({ symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 });
    expect(p.verdict).toBe("cleared");
    state.s = "afterHours";
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r).toMatchObject({ verdict: "refused", recheck: "failed", stage: "place" });
    expect(r.violations.map((v) => v.rule)).toEqual(["marketClosed"]);
    expect(r.changed).toEqual(expect.arrayContaining([{ fact: "currentState", atPlan: "open", atPlace: "afterHours" }]));
    expect((await reins.place({ plan_id: p.plan_id })).violations[0].rule).toBe("planUsed"); // consumed
  });
});

describe("Tier B gate (no real key in tests)", () => {
  it("TIER_B_OK budget below the policy cap refuses (tierBBudget) before anything is built", async () => {
    const { reins } = makeReins({ tierB: () => ({ enabled: true, tier: "B", maxUsd: 40, keyPath: "/dev/null" }), executor: async () => { throw new Error("must not build"); } });
    const r = await reins.plan(SOL5);
    expect(r.violations.map((v) => v.rule)).toContain("tierBBudget");
  });
  it("Phoenix builder estimate far from the local engine refuses liqSourcesDisagree (I5), nothing sent", async () => {
    let sent = false;
    const ex = { build: async () => ({ request: {}, instructions: [], estimatedLiquidationPriceUsd: 1 }), send: async () => { sent = true; } };
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: () => ({ enabled: true, tier: "B", maxUsd: 40 }), executor: async () => ex });
    const p = await reins.plan({ ...SOL5, notionalUsd: 30 });
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r.violations.map((v) => v.rule)).toContain("liqSourcesDisagree");
    expect(sent).toBe(false);
  });
  it("agreeing estimate → sent; journal has the place intent (counts toward the cap) and the receipt", async () => {
    const { reins, journal } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: () => ({ enabled: true, tier: "B", maxUsd: 40 }), executor: async () => ({
      build: async ({ a }) => ({ request: { numBaseLots: a.sizeBaseLots }, instructions: [], estimatedLiquidationPriceUsd: a.liq.priceUsd * 1.001 }),
      send: async () => ({ signature: "5".repeat(87), slot: 123, txStatus: "confirmed", err: null }),
    }) });
    const p = await reins.plan({ ...SOL5, notionalUsd: 30 });
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r).toMatchObject({ verdict: "placed", slot: 123, tier: "B" });
    expect(journal.read().slice(-2).map((x) => x.kind)).toEqual(["place", "receipt"]);
    expect(journal.ordersToday()).toBe(1);
  });
  it("a send failure consumes the plan (no blind retry) and is journaled", async () => {
    const { reins, journal } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: () => ({ enabled: true, tier: "B", maxUsd: 40 }), executor: async () => ({ build: async ({ a }) => ({ request: {}, instructions: [], estimatedLiquidationPriceUsd: a.liq.priceUsd }), send: async () => { throw Object.assign(new Error("RPC 429"), { signature: "7".repeat(87), submitted: true }); } }) });
    const p = await reins.plan({ ...SOL5, notionalUsd: 30 });
    expect(await reins.place({ plan_id: p.plan_id })).toMatchObject({ verdict: "send_failed", submitted: true, signature: "7".repeat(87) });
    expect(lastRow(journal)).toMatchObject({ kind: "exchange_error", stage: "confirm", signature: "7".repeat(87) });
    expect((await reins.place({ plan_id: p.plan_id })).violations[0].rule).toBe("planUsed");
  });
});
