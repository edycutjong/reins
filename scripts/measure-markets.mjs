#!/usr/bin/env node
// a10/a13: the market census every published market number comes from. One live call to
// GET /v1/view/exchange/markets (+ the calendar transition of each distinct calendar), written to
// evidence/markets-census.json with the fetch time. Re-run it; numbers on any page must match its latest output.
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";

const px = createPhoenixRest();
const r = await px.markets();
const markets = r.body.markets ?? r.body;

const count = (xs, key) => xs.reduce((acc, x) => ((acc[key(x)] = (acc[key(x)] ?? 0) + 1), acc), {});
const tier1 = (m) => m.leverageTiers?.[0] ?? {};
const byClass = count(markets, (m) => m.metadata?.assetClass ?? "unknown");
const calendars = count(markets.filter((m) => m.metadata?.calendar?.id), (m) => m.metadata.calendar.id);

// Earnings dates: present on which markets, and in what shape (N8b depends on it).
const withEarnings = markets.filter((m) => Array.isArray(m.metadata?.earningsDatesV2) && m.metadata.earningsDatesV2.length);

// One live next-transition per distinct calendar (the N8a rule reads this per market).
const transitions = {};
for (const id of Object.keys(calendars)) {
  const sample = markets.find((m) => m.metadata?.calendar?.id === id);
  try {
    const t = await px.nextCalendarTransition(sample.symbol);
    transitions[id] = { sampleSymbol: sample.symbol, currentState: t.body.currentState, nextMarketState: t.body.nextMarketState, utcNextTransition: t.body.utcNextTransition, fetchedAt: t.fetchedAt };
  } catch (e) {
    transitions[id] = { sampleSymbol: sample.symbol, error: e.message };
  }
}

const sol = markets.find((m) => m.symbol === "SOL");
const census = {
  source: r.url,
  fetchedAt: r.fetchedAt,
  marketCount: markets.length,
  byAssetClass: byClass,
  noAssetClassSymbols: markets.filter((m) => !m.metadata?.assetClass).map((m) => m.symbol), // FX pairs carry no assetClass in the API
  isolatedOnlySymbols: markets.filter((m) => m.isolatedOnly).map((m) => m.symbol),
  byMarketStatus: count(markets, (m) => m.marketStatus),
  isolatedOnly: count(markets, (m) => String(!!m.isolatedOnly)),
  tier1MaxLeverage: count(markets, (m) => `${tier1(m).maxLeverage}x`),
  maintenanceFactorBps: count(markets, (m) => String(m.riskFactors?.maintenanceBps)),
  calendars,
  calendarTransitions: transitions,
  earningsDatesV2: {
    marketsWithDates: withEarnings.length,
    byAssetClass: count(withEarnings, (m) => m.metadata?.assetClass ?? "unknown"),
    sample: withEarnings.slice(0, 5).map((m) => ({ symbol: m.symbol, earningsDatesV2: m.metadata.earningsDatesV2 })),
  },
  SOL: sol && {
    takerFee: sol.takerFee,
    makerFee: sol.makerFee,
    tier1: { maxLeverage: tier1(sol).maxLeverage, maxSizeBaseLots: tier1(sol).maxSizeBaseLots, baseLotsDecimals: sol.baseLotsDecimals },
    tier2MaxLeverage: sol.leverageTiers?.[1]?.maxLeverage ?? null,
    maintenanceBps: sol.riskFactors?.maintenanceBps,
    isolatedOnly: sol.isolatedOnly,
  },
};

mkdirSync(new URL("../evidence/", import.meta.url), { recursive: true });
writeFileSync(new URL("../evidence/markets-census.json", import.meta.url), JSON.stringify(census, null, 1) + "\n");
console.log(JSON.stringify({ marketCount: census.marketCount, byAssetClass: byClass, isolatedOnly: census.isolatedOnly, tier1MaxLeverage: census.tier1MaxLeverage, maintenanceFactorBps: census.maintenanceFactorBps, calendars, transitions, earnings: census.earningsDatesV2.marketsWithDates, SOL: census.SOL }, null, 1));
