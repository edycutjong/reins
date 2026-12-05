// P5a (first real Tier B orders, 2026-12-05): what the mainnet run taught, locked in.
import { describe, it, expect } from "vitest";
import { makeReins } from "./helpers/reins.mjs";
import { sizeFits } from "../src/fits.mjs";
import { positionsFromState, restingFromState, distancePct } from "../src/phoenix/postfill.mjs";
import { buildOrderRequest, buildCloseRequest } from "../src/phoenix/tx.mjs";
import { worstFillUsd, localLiqAtFill, TIER_LABEL_REFUSED_B } from "../src/plan.mjs";
import { renderDemo } from "../src/demo.mjs";
import { memoryJournal } from "../src/journal.mjs";

const TB = () => ({ enabled: true, tier: "B", maxUsd: 50, owner: "Owner1111111111111111111111111111111111111", pdaIndex: 0 });
const SIG = "5".repeat(87);
const SOL40x2 = { symbol: "SOL", side: "long", notionalUsd: 40, leverage: 2 };
const state = (positions = [], extra = {}) => ({ snapshot: { subaccounts: [{ subaccountIndex: 0, collateral: "41000000", positions: [], orders: [], triggers: [] }, { subaccountIndex: 1, collateral: "0", positions, orders: [], triggers: [], margin: { positions: Object.fromEntries(positions.map((p) => [p.symbol, { liquidationPrice: { ui: String(p.liq) } }])) }, ...extra }] } });
// An executor shaped like src/phoenix/tx.mjs createExecutor, with spies.
const exec = ({ enh, calls }) => async () => ({
  authority: "Owner1111111111111111111111111111111111111", pdaIndex: 0,
  build: async ({ facts, order, a, policy }) => ({ request: {}, instructions: [], estimatedLiquidationPriceUsd: typeof enh === "function" ? enh({ facts, order, a, policy }) : enh }),
  buildClose: async ({ lots }) => { calls.push(["buildClose", lots]); return { request: {}, instructions: [], programs: [] }; },
  send: async () => { calls.push(["send"]); return { signature: SIG, slot: 1, txStatus: "confirmed", err: null }; },
});

describe("Tier B request shape (measured against Phoenix's builder on mainnet)", () => {
  const facts = { symbol: "SOL", isolatedOnly: true, markPriceUsd: 100, baseLotsDecimals: 2, restMarket: { tickSize: 1 } };
  it("the agent key pays (feePayer): otherwise Phoenix makes the OWNER sign the isolated subaccount's registration", () => {
    const r = buildOrderRequest({ facts, order: { side: "long" }, a: { sizeBaseLots: 20, marginUsd: 10 }, policy: { maxSlippageBps: 30 }, authority: "OWNER", positionAuthority: "AGENT", feePayer: "AGENT" });
    expect(r).toMatchObject({ authority: "OWNER", positionAuthority: "AGENT", feePayer: "AGENT", side: "bid", numBaseLots: 20, transferAmount: 10_000_000 });
  });
  it("close of a long = reduce-only ask for the whole position with a proceeds floor 1 % under the mark", () => {
    const r = buildCloseRequest({ facts, lots: 34, boundBps: 100, authority: "OWNER", positionAuthority: "AGENT", feePayer: "AGENT" });
    expect(r).toMatchObject({ side: "ask", numBaseLots: 34, isReduceOnly: true, feePayer: "AGENT" });
    expect(r.minQuoteLotsToFill).toBe(Math.floor(0.34 * 100 * 0.99 * 1e6));
    const s = buildCloseRequest({ facts, lots: -34, boundBps: 100, authority: "OWNER" });
    expect(s).toMatchObject({ side: "bid", numBaseLots: 34, isReduceOnly: true });
    expect(s.maxPriceInTicks).toBeGreaterThan(0);
  });
});

describe("liquidation cross-check compares like with like", () => {
  it("worst-case fill = mark + maxSlippageBps for a buy (the price Phoenix's builder estimates at)", () => {
    expect(worstFillUsd({ markPriceUsd: 100 }, { side: "long" }, { maxSlippageBps: 30 })).toBeCloseTo(100.3, 10);
    expect(worstFillUsd({ markPriceUsd: 100 }, { side: "short" }, { maxSlippageBps: 30 })).toBeCloseTo(99.7, 10);
  });
  it("a 2x order whose builder estimate is at the worst-case fill places (it was refused when compared at the mark)", async () => {
    const calls = [];
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exec({ calls, enh: ({ facts, order, a, policy }) => localLiqAtFill(facts, order, a.marginUsd, worstFillUsd(facts, order, policy)) }) });
    const p = await reins.plan(SOL40x2);
    expect(p.verdict).toBe("cleared");
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r.verdict).toBe("placed");
    expect(r.liquidationCheck.localAtWorstFillUsd).toBeGreaterThan(r.liquidationCheck.localEstimateUsd);
  });
  it("a builder estimate far from the local engine at the same fill still refuses before signing", async () => {
    const calls = [];
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exec({ calls, enh: ({ facts, order, a, policy }) => localLiqAtFill(facts, order, a.marginUsd, worstFillUsd(facts, order, policy)) * 1.02 }) });
    const r = await reins.place({ plan_id: (await reins.plan(SOL40x2)).plan_id });
    expect(r.violations.map((v) => v.rule)).toContain("liqSourcesDisagree");
    expect(r.violations[0].detail).toMatch(/worst-case fill/);
    expect(calls).toEqual([]);
  });
});

describe("post-fill check when the builder gives no estimate (I6)", () => {
  const hawkeye = (liq) => async () => ({ ok: true, liquidationPriceUsd: liq, markPriceUsd: undefined });
  it("Phoenix's liquidation read after the fill (trader state + Hawkeye) clears the floor → placed, no close", async () => {
    const calls = [];
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exec({ calls, enh: null }), sleep: async () => {},
      tierBReads: { state: async () => state([{ symbol: "SOL", basePositionLots: "34", liq: 1 }]), hawkeye: hawkeye(1) } });
    const r = await reins.place({ plan_id: (await reins.plan(SOL40x2)).plan_id });
    expect(r.verdict).toBe("placed");
    expect(r.liquidationCheck.postFill).toMatchObject({ status: "verified", breach: false, subaccountIndex: 1 });
    expect(r.liquidationCheck.autoClose).toBeUndefined();
    expect(calls).toEqual([["send"]]);
  });
  it("Phoenix's liquidation under the floor after the fill → Reins closes the position at once (reduce-only)", async () => {
    const calls = [];
    const { reins, journal } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exec({ calls, enh: null }), sleep: async () => {},
      tierBReads: { state: async () => state([{ symbol: "SOL", basePositionLots: "34", liq: 1e9 }]), hawkeye: async () => ({ ok: false, err: "x" }) } });
    const r = await reins.place({ plan_id: (await reins.plan(SOL40x2)).plan_id });
    expect(r.liquidationCheck.postFill.breach).toBe(true);
    expect(r.liquidationCheck.autoClose).toMatchObject({ verdict: "closed" });
    expect(calls).toEqual([["send"], ["buildClose", 34], ["send"]]);
    expect(journal.read().filter((x) => x.kind === "close")[0]).toMatchObject({ reason: "postFillBelowFloor", client: "reins (auto-close)" });
  });
  it("no readable Phoenix liquidation after a no-estimate fill → closes (cannot verify = not kept)", async () => {
    const calls = [];
    let reads = 0;
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exec({ calls, enh: null }), sleep: async () => {},
      tierBReads: { state: async () => (++reads <= 6 ? state([]) : state([{ symbol: "SOL", basePositionLots: "34", liq: 50 }])), hawkeye: hawkeye(50) } });
    const r = await reins.place({ plan_id: (await reins.plan(SOL40x2)).plan_id });
    expect(r.liquidationCheck.postFill.status).toBe("unverified");
    expect(calls.map((c) => c[0])).toEqual(["send", "buildClose", "send"]);
  });
});

describe("close_position / cancel_all (Tier B)", () => {
  it("without Tier B: tierBNotEnabled; with it and no position: nothing-to-close, nothing sent", async () => {
    const a = makeReins();
    expect((await a.reins.close({ symbol: "SOL" })).violations[0].rule).toBe("tierBNotEnabled");
    const calls = [];
    const { reins } = makeReins({ tierB: TB, executor: exec({ calls, enh: null }), tierBReads: { state: async () => state([]), hawkeye: async () => ({}) } });
    expect(await reins.close({ symbol: "sol" })).toMatchObject({ verdict: "nothing-to-close", symbol: "SOL" });
    expect(calls).toEqual([]);
  });
  it("a held position closes in full, then the account is re-read", async () => {
    const calls = [];
    let n = 0;
    const { reins } = makeReins({ tierB: TB, executor: exec({ calls, enh: null }), sleep: async () => {}, tierBReads: { state: async () => (n++ === 0 ? state([{ symbol: "SOL", basePositionLots: "34", liq: 29 }]) : state([])), hawkeye: async () => ({}) } });
    const r = await reins.close({ symbol: "SOL" });
    expect(r).toMatchObject({ verdict: "closed", closedLots: 34, remainingLots: 0, signature: SIG });
    expect(calls).toEqual([["buildClose", 34], ["send"]]);
  });
  it("cancel_all reads the account and never sends; resting orders from outside Reins are refused with the count", async () => {
    const calls = [];
    const ok = makeReins({ tierB: TB, executor: exec({ calls, enh: null }), tierBReads: { state: async () => state([]), hawkeye: async () => ({}) } });
    expect(await ok.reins.cancelAll()).toMatchObject({ verdict: "nothing-to-cancel", orders: 0, triggers: 0 });
    const busy = makeReins({ tierB: TB, executor: exec({ calls, enh: null }), tierBReads: { state: async () => state([], { orders: [{}, {}] }), hawkeye: async () => ({}) } });
    expect((await busy.reins.cancelAll()).violations[0]).toMatchObject({ rule: "restingOutsideReins", value: 2 });
    expect(calls).toEqual([]);
  });
});

describe("Tier B: the fits Reins offers clear at place time (real Claude Code session, 2026-12-05)", () => {
  it("SOL $40 @10x refused → the same-margin fit is planned AND placed against a worst-case-fill builder estimate", async () => {
    const calls = [];
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exec({ calls, enh: ({ facts, order, a, policy }) => localLiqAtFill(facts, order, a.marginUsd, worstFillUsd(facts, order, policy)) }) });
    const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 40, leverage: 10 });
    expect(r.violations.map((v) => v.rule)).toContain("minLiqDistancePct");
    expect(r.card.liquidation.source).toMatch(/worst-case fill/);
    const fit = r.fits.options[0];
    expect(fit.strategy).toBe("same margin, lower leverage");
    const p = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: fit.notionalUsd, leverage: fit.leverage });
    expect(p.verdict).toBe("cleared");
    expect((await reins.place({ plan_id: p.plan_id })).verdict).toBe("placed");
  });
});

describe("small fixes found by the run", () => {
  it("what-fits for a small Tier B ticket finds same margin / lower leverage (0.1x was under one lot)", () => {
    // SOL-like: refuses under one lot ($0.58) and above 5x (liquidation floor).
    const evalOrder = (o) => ({ violations: [...(o.notionalUsd < 0.58 ? [{ rule: "belowOneLot" }] : []), ...(o.leverage > 5 ? [{ rule: "minLiqDistancePct" }] : [])], a: null });
    const opts = sizeFits({ symbol: "SOL", side: "long", notionalUsd: 40, leverage: 10 }, evalOrder, ["minLiqDistancePct"]);
    expect(opts[0]).toMatchObject({ strategy: "same margin, lower leverage", leverage: 5, notionalUsd: 20 });
  });
  it("a refusal with a funded account never wears the signature label", async () => {
    const { reins } = makeReins({ tierB: TB, executor: async () => { throw new Error("must not build"); } });
    const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 });
    expect(r.verdict).toBe("refused");
    expect(r.tierLabel).toBe(TIER_LABEL_REFUSED_B);
    expect(r.tierLabel).not.toMatch(/signature ↗/);
  });
  it("trader-state readers: positions with subaccount + Phoenix liquidation; resting counts; distance", () => {
    const s = state([{ symbol: "BTC", basePositionLots: "4", liq: 20282 }], { orders: [{}], triggers: [{}, {}] });
    expect(positionsFromState(s)).toEqual([expect.objectContaining({ symbol: "BTC", subaccountIndex: 1, basePositionLots: 4, liquidationPriceUsd: 20282 })]);
    expect(restingFromState(s)).toEqual({ orders: 1, triggers: 2 });
    expect(distancePct(100, 80)).toBeCloseTo(20, 10);
  });
  it("DEMO.md renders a close and an open's post-fill liquidation line", () => {
    const j = memoryJournal({ now: () => new Date("2026-12-05T08:20:00Z") });
    j.append({ kind: "receipt", symbol: "SOL", side: "long", notionalUsd: 20, leverage: 2, signature: SIG, slot: 7, txStatus: "confirmed", builderLiqUsd: 29.2, postFill: { status: "verified", phoenixStateLiqUsd: 29.06, phoenixStateDistancePct: 49.78, hawkeye: { liquidationPriceUsd: 29.06 }, localLiqUsd: 29.04, breach: false } });
    j.append({ kind: "receipt", action: "close", symbol: "SOL", signature: SIG, slot: 8, txStatus: "confirmed" });
    const md = renderDemo(j.read());
    expect(md).toMatch(/liq: Phoenix \$29\.06 \(49\.78 %\), Hawkeye \$29\.06, builder \$29\.2, local \$29\.04/);
    expect(md).toMatch(/SOL close \(reduce-only\)/);
  });
});
