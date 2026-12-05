import { describe, it, expect } from "vitest";
import { gatherFacts, assess, walkBook, tierFor, sessionAt, ReinsUnavailable, UnknownMarket, publicFacts } from "../src/phoenix/facts.mjs";
import { fixturePx, fixtureBody, capturedAt } from "./helpers/fixtures.mjs";
import { OPEN, factsOf } from "./helpers/facts.mjs";

describe("facts from captured Phoenix responses", () => {
  it("SOL: no calendar on Phoenix (404 market_calendar_not_configured) is a fact, not a failure", async () => {
    const f = await factsOf("SOL");
    expect(f.kind).toBe("crypto");
    expect(f.calendar).toMatchObject({ configured: false, currentState: "open" });
    expect(f.sources.find((s) => s.endpoint.endsWith("next-market-calendar-transition")).status).toBe(404);
    expect(f.maxLeverage).toBe(25);
    expect(f.markPriceUsd).toBeGreaterThan(0);
    expect(f.sources.length).toBe(6);
    for (const s of f.sources) expect(s.fetchedAt).toMatch(/^2026-12-0[45]T/);
  });
  it("TSLA: equity on us_equities_extended, open, next transition to afterHours", async () => {
    const f = await factsOf("TSLA");
    const t = fixtureBody(OPEN, "/v1/market/TSLA/next-market-calendar-transition");
    expect(f.kind).toBe("equity");
    expect(f.calendar).toMatchObject({ configured: true, calendarId: "us_equities_extended", currentState: t.currentState, utcNextTransition: t.utcNextTransition, nextMarketState: t.nextMarketState });
    expect(f.earningsDates.length).toBeGreaterThan(0);
  });
  it("GOLD: closed (afterHours) → also reads the calendar JSON to name the session", async () => {
    const f = await factsOf("GOLD");
    expect(f.kind).toBe("commodity");
    expect(f.calendar.currentState).toBe("afterHours");
    expect(f.sources.map((s) => s.endpoint)).toContain("/v1/market/GOLD/market-calendar");
  });
  it("funding: annualised = latest % per interval × intervals per year; sign → payer", async () => {
    const f = await factsOf("SOL");
    const rates = fixtureBody(OPEN, "/v1/funding/SOL/rates").rates;
    const latest = [...rates].sort((a, b) => a.timestamp - b.timestamp).at(-1);
    expect(f.funding.ratePctPerInterval).toBe(Number(latest.fundingRatePercentage));
    expect(f.funding.annualisedPct).toBeCloseTo(Number(latest.fundingRatePercentage) * 8760, 9);
    expect(f.funding.payer).toBe(Number(latest.fundingRatePercentage) > 0 ? "longs pay shorts" : "shorts pay longs");
  });
  it("unknown symbol → UnknownMarket; a 5xx → ReinsUnavailable naming the endpoint", async () => {
    await expect(gatherFacts(fixturePx(OPEN), "NOPE", { now: () => capturedAt(OPEN) })).rejects.toBeInstanceOf(UnknownMarket);
    const px = fixturePx(OPEN, { fail: { "/v1/view/orderbook/SOL": 503 } });
    const e = await gatherFacts(px, "SOL", { now: () => capturedAt(OPEN) }).catch((x) => x);
    expect(e).toBeInstanceOf(ReinsUnavailable);
    expect(e.endpoint).toBe("/v1/view/orderbook/SOL");
  });
  it("publicFacts drops the raw market body and keeps the sources", async () => {
    const p = publicFacts(await factsOf("SOL"));
    expect(p.restMarket).toBeUndefined();
    expect(p.sources.length).toBe(6);
  });
});

describe("order assessment", () => {
  it("walkBook averages across levels and reports a book too thin to fill", () => {
    const book = { bids: [[99, 1]], asks: [[101, 1], [102, 1]], mid: 100 };
    expect(walkBook(book, "long", 2)).toMatchObject({ filled: true, avgPrice: 101.5, slippageBps: 150 });
    expect(walkBook(book, "long", 3)).toMatchObject({ filled: false, slippageBps: null });
    expect(walkBook(book, "short", 1)).toMatchObject({ filled: true, slippageBps: 100 });
  });
  it("tierFor picks the first tier whose size bound covers the position; beyond the last → index -1", () => {
    const tiers = [{ maxLeverage: 25, maxSizeBaseLots: 100 }, { maxLeverage: 1, maxSizeBaseLots: 101 }];
    expect(tierFor(tiers, 100)).toMatchObject({ index: 0, maxLeverage: 25 });
    expect(tierFor(tiers, 101)).toMatchObject({ index: 1, maxLeverage: 1 });
    expect(tierFor(tiers, 102)).toMatchObject({ index: -1, maxLeverage: 0 });
  });
  it("SOL $500 at 10×: Phoenix margin engine puts liquidation < 10 % away; $250 at 5× > 15 %", async () => {
    const f = await factsOf("SOL");
    const a10 = assess(f, { symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 });
    const a5 = assess(f, { symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 });
    expect(a10.marginUsd).toBe(50);
    expect(a10.liq.distancePct).toBeLessThan(10);
    expect(a5.liq.distancePct).toBeGreaterThan(15);
    expect(a10.liq.source).toMatch(/hypothetical/);
    expect(a10.sizeBaseLots).toBe(Math.floor((500 / f.markPriceUsd) * 100));
  });
});

describe("calendar session (Phoenix calendar JSON, US Eastern)", () => {
  const cal = fixtureBody(OPEN, "/v1/market/TSLA/market-calendar").calendar;
  it("Saturday is INTERNAL; Wednesday 10:00 ET is CASH_SESSION; Friday 21:00 ET is INTERNAL", () => {
    expect(sessionAt(cal, new Date("2026-12-12T15:00:00Z")).mode).toBe("INTERNAL");
    expect(sessionAt(cal, new Date("2026-12-09T15:00:00Z")).mode).toBe("CASH_SESSION");
    expect(sessionAt(cal, new Date("2026-12-12T02:00:00Z")).mode).toBe("INTERNAL");
  });
  it("reads the older weekly_schedule {MODE: [...]} shape too", () => {
    const old = { weekly_schedule: { Sat: { INTERNAL: [{ start: "00:00:00", end: "00:00:00" }] } } };
    expect(sessionAt(old, new Date("2026-12-12T15:00:00Z")).mode).toBe("INTERNAL");
  });
});

describe("lite facts (what-fits candidates)", () => {
  it("market params from the markets list, mark from the stats feed, each cited", async () => {
    const px = fixturePx(OPEN);
    const f = await gatherFacts(px, "BTC", { now: () => capturedAt(OPEN), lite: true, withSession: false });
    expect(f.sources.map((s) => s.endpoint)).toEqual(["/v1/view/exchange/status", "/v1/view/exchange/markets", "/v1/market/BTC/next-market-calendar-transition", "/v1/funding/BTC/rates", "/v1/view/orderbook/BTC", "/v1/markets/stats/latest"]);
    const full = await gatherFacts(fixturePx(OPEN), "BTC", { now: () => capturedAt(OPEN) });
    expect(f.leverageTiers).toEqual(full.leverageTiers);
    expect(Math.abs(f.markPriceUsd - full.markPriceUsd) / full.markPriceUsd).toBeLessThan(0.01);
  });
});
