// Every Phoenix-native rule: pass, refuse, boundary. Facts come from captured REAL responses; edge cases are
// DERIVED by editing one field of those facts in the test (named here, never shown on a judged surface).
import { describe, it, expect, beforeAll } from "vitest";
import { assess } from "../src/phoenix/facts.mjs";
import { evaluate, RULES, RULE_IDS, earningsInstant } from "../src/rules/phoenix.mjs";
import { factsOf, pagePolicy, OPEN } from "./helpers/facts.mjs";
import { capturedAt } from "./helpers/fixtures.mjs";

let SOL, TSLA, GOLD;
const NOW = capturedAt(OPEN);
beforeAll(async () => { [SOL, TSLA, GOLD] = await Promise.all(["SOL", "TSLA", "GOLD"].map((s) => factsOf(s))); });

const run = (facts, order, { policy = pagePolicy(), now = NOW, ordersToday = 0, existing = 0 } = {}) => {
  const o = { symbol: facts.symbol, side: "long", notionalUsd: 250, leverage: 5, ...order };
  const a = assess(facts, o, { existingPositionUsd: existing });
  return evaluate({ facts, order: o, a, policy, now, ordersToday });
};
const rules = (vs) => vs.map((v) => v.rule);

describe("baseline", () => {
  it("SOL long $250 at 5× clears every rule on the page policy", () => expect(run(SOL, {})).toEqual([]));
  it("every rule id is listed once", () => { expect(new Set(RULE_IDS).size).toBe(RULE_IDS.length); expect(RULES.length).toBe(16); });
});

describe("exchange / market state", () => {
  it("exchange runningState not active refuses (derived)", () => expect(rules(run({ ...SOL, exchange: { ...SOL.exchange, runningState: "paused" } }, {}))).toContain("exchangeNotActive"));
  it("marketStatus not active refuses (derived)", () => expect(rules(run({ ...SOL, marketStatus: "closeOnly" }, {}))).toContain("marketNotActive"));
});

describe("allowedMarkets", () => {
  it("* allows any market", () => expect(rules(run(SOL, {}))).not.toContain("allowedMarkets"));
  it("a list without the symbol refuses; with it passes (case-insensitive)", () => {
    expect(rules(run(SOL, {}, { policy: pagePolicy({ allowedMarkets: ["BTC"] }) }))).toEqual(["allowedMarkets"]);
    expect(run(SOL, {}, { policy: pagePolicy({ allowedMarkets: ["btc", "sol"] }) })).toEqual([]);
  });
});

describe("N8a marketClosed (next-market-calendar-transition.currentState)", () => {
  it("GOLD afterHours (captured) refuses with Phoenix's own fields", () => {
    const v = run(GOLD, {});
    expect(rules(v)).toEqual(["marketClosed"]);
    expect(v[0]).toMatchObject({ field: "currentState", value: "afterHours", source: "/v1/market/GOLD/next-market-calendar-transition", utcNextTransition: GOLD.calendar.utcNextTransition });
  });
  it("blockWhenMarketClosed=false lets it through", () => expect(rules(run(GOLD, {}, { policy: pagePolicy({ blockWhenMarketClosed: false }) }))).not.toContain("marketClosed"));
  it("a market with no Phoenix calendar (SOL, 24/7) never trips it", () => expect(rules(run(SOL, {}))).not.toContain("marketClosed"));
  it("TSLA open (captured) passes", () => expect(rules(run(TSLA, {}))).not.toContain("marketClosed"));
});

describe("N8a closeTransitionSoon", () => {
  const at = (mins) => new Date(new Date(TSLA.calendar.utcNextTransition).getTime() - mins * 60000);
  it("10 min before open→afterHours refuses at a 30-min policy", () => expect(rules(run(TSLA, {}, { now: at(10) }))).toContain("closeTransitionSoon"));
  it("boundary: exactly 30 min passes, 29.9 refuses", () => {
    expect(rules(run(TSLA, {}, { now: at(30) }))).not.toContain("closeTransitionSoon");
    expect(rules(run(TSLA, {}, { now: at(29.9) }))).toContain("closeTransitionSoon");
  });
  it("a transition back to open is not a close", () => expect(rules(run({ ...TSLA, calendar: { ...TSLA.calendar, nextMarketState: "open" } }, {}, { now: at(5) }))).not.toContain("closeTransitionSoon"));
});

describe("N8b earningsWindow (metadata.earningsDatesV2)", () => {
  const e = () => TSLA.earningsDates[0];
  it("TSLA earnings (captured date) inside the window refuses; outside passes", () => {
    const t = earningsInstant(e());
    expect(rules(run(TSLA, {}, { now: new Date(t.getTime() - 86_400_000) }))).toContain("earningsWindow");
    expect(rules(run(TSLA, {}, { now: new Date(t.getTime() - 3 * 86_400_000) }))).not.toContain("earningsWindow");
  });
  it("boundary: exactly windowDays before passes the window edge inclusively; after the report passes", () => {
    const t = earningsInstant(e()).getTime();
    expect(rules(run(TSLA, {}, { now: new Date(t - 2 * 86_400_000) }))).toContain("earningsWindow");
    expect(rules(run(TSLA, {}, { now: new Date(t + 60_000) }))).not.toContain("earningsWindow");
  });
  it("earningsWindowDays 0 disables it", () => expect(rules(run(TSLA, {}, { now: new Date(earningsInstant(e()).getTime() - 3600_000), policy: pagePolicy({ earningsWindowDays: 0 }) }))).not.toContain("earningsWindow"));
  it("amc = 21:00 UTC, bmo = 13:00 UTC", () => {
    expect(earningsInstant({ date: "2027-01-27", time: "amc" }).toISOString()).toBe("2027-01-27T21:00:00.000Z");
    expect(earningsInstant({ date: "2027-01-27", time: "bmo" }).toISOString()).toBe("2027-01-27T13:00:00.000Z");
  });
});

describe("maxLeverage (user) and N8c leverageTier (Phoenix)", () => {
  it("SOL 25×: user cap 10 refuses and shows Phoenix's tier-1 max", () => {
    const v = run(SOL, { leverage: 25, notionalUsd: 250 });
    expect(rules(v)).toContain("maxLeverage");
    expect(v.find((x) => x.rule === "maxLeverage").phoenixTier1Max).toBe(25);
  });
  it("boundary: exactly the cap passes", () => expect(rules(run(SOL, { leverage: 10, notionalUsd: 100 }, { policy: pagePolicy({ minLiqDistancePct: 0 }) }))).not.toContain("maxLeverage"));
  it("above Phoenix's tier max for the size refuses (26× on SOL, policy cap raised)", () => {
    const v = run(SOL, { leverage: 26, notionalUsd: 260 }, { policy: pagePolicy({ maxLeverage: 50, minLiqDistancePct: 0 }) });
    expect(rules(v)).toContain("leverageTier");
  });
  it("a size beyond the first tier drops Phoenix's max to that tier's (derived tiers)", () => {
    const f = { ...SOL, leverageTiers: [{ maxLeverage: 25, maxSizeBaseLots: 100 }, { maxLeverage: 2, maxSizeBaseLots: 1e12 }] };
    const v = run(f, { leverage: 5, notionalUsd: 250 });
    expect(v.find((x) => x.rule === "leverageTier")).toMatchObject({ tier: 1, limit: 2 });
  });
});

describe("openInterestCap", () => {
  it("refuses when OI + size would pass Phoenix's cap (derived OI)", () => {
    const a = assess(SOL, { symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 });
    expect(rules(run({ ...SOL, openInterestBaseLots: SOL.openInterestCapBaseLots - a.sizeBaseLots + 1 }, {}))).toContain("openInterestCap");
    expect(rules(run({ ...SOL, openInterestBaseLots: SOL.openInterestCapBaseLots - a.sizeBaseLots }, {}))).not.toContain("openInterestCap");
  });
});

describe("N8d fundingAgainst", () => {
  const withRate = (pctPerHour) => ({ ...SOL, funding: { ...SOL.funding, ratePctPerInterval: pctPerHour, annualisedPct: pctPerHour * 8760, payer: pctPerHour > 0 ? "longs pay shorts" : "shorts pay longs" } });
  it("longs paying > 50 %/yr refuse a long, not a short", () => {
    expect(rules(run(withRate(0.01), {}))).toContain("fundingAgainst"); // 87.6 %/yr
    expect(rules(run(withRate(0.01), { side: "short" }))).not.toContain("fundingAgainst");
  });
  it("shorts paying refuse a short", () => expect(rules(run(withRate(-0.01), { side: "short" }))).toContain("fundingAgainst"));
  it("boundary: exactly the limit passes", () => expect(rules(run(withRate(50 / 8760), {}))).not.toContain("fundingAgainst"));
  it("no funding data refuses (fundingUnknown), never guessed", () => expect(rules(run({ ...SOL, funding: null }, {}))).toContain("fundingUnknown"));
  it("captured SOL funding (~11 %/yr) passes", () => expect(rules(run(SOL, {}))).not.toContain("fundingAgainst"));
});

describe("N8e marginMode", () => {
  it("allowCrossMarkets=false refuses a cross-capable market (SOL isolatedOnly=false), passes an isolated-only one", () => {
    const p = pagePolicy({ allowCrossMarkets: false });
    expect(rules(run(SOL, {}, { policy: p }))).toContain("marginMode");
    expect(rules(run({ ...SOL, isolatedOnly: true }, {}, { policy: p }))).not.toContain("marginMode");
  });
});

describe("N8f carried caps", () => {
  it("maxNotionalUsd caps the POSITION (existing + order)", () => {
    const p = pagePolicy({ maxNotionalUsd: 300 });
    expect(rules(run(SOL, {}, { policy: p }))).not.toContain("maxNotionalUsd");
    expect(rules(run(SOL, {}, { policy: p, existing: 100 }))).toContain("maxNotionalUsd");
    expect(rules(run(SOL, { notionalUsd: 300, leverage: 5 }, { policy: p }))).not.toContain("maxNotionalUsd"); // boundary
  });
  it("minLiqDistancePct: SOL $500 at 10× refuses alone (hero rung 3); boundary at the measured distance", () => {
    const v = run(SOL, { notionalUsd: 500, leverage: 10 });
    expect(rules(v)).toEqual(["minLiqDistancePct"]);
    const d = v[0].value;
    expect(rules(run(SOL, { notionalUsd: 500, leverage: 10 }, { policy: pagePolicy({ minLiqDistancePct: Math.floor(d) }) }))).not.toContain("minLiqDistancePct");
  });
  it("below one base lot refuses", () => expect(rules(run(SOL, { notionalUsd: 0.1, leverage: 1 }))).toContain("belowLotSize"));
  it("a failing liquidation estimate refuses (liquidationUnknown), never guessed", () => {
    const o = { symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 };
    const a = assess(SOL, o, { liquidation: () => { throw new Error("engine down"); } });
    expect(rules(evaluate({ facts: SOL, order: o, a, policy: pagePolicy(), now: NOW, ordersToday: 0 }))).toContain("liquidationUnknown");
  });
  it("maxSlippageBps: walking the captured book; a book too thin refuses", () => {
    expect(rules(run(SOL, {}, { policy: pagePolicy({ maxSlippageBps: 0 }) }))).toContain("maxSlippageBps");
    expect(rules(run({ ...SOL, book: { ...SOL.book, asks: SOL.book.asks.slice(0, 1).map(([p]) => [p, 0.01]) } }, {}))).toContain("maxSlippageBps");
  });
  it("dailyOrderCap counts placed orders; boundary cap-1 passes", () => {
    expect(rules(run(SOL, {}, { ordersToday: 30 }))).toContain("dailyOrderCap");
    expect(rules(run(SOL, {}, { ordersToday: 29 }))).not.toContain("dailyOrderCap");
  });
});
