#!/usr/bin/env node
// a10: how often funding runs hot on Phoenix, per market, over the last ~7 days of hourly intervals.
// Source: GET /v1/funding/{symbol}/rates for every market (`fundingRatePercentage` = percent per 1-hour interval; same
// unit as /v1/markets/stats/latest `current_funding_rate`, where x 8760 = `annualized_funding_rate`).
// NOT /v1/funding/overview: its `fundingRate` disagrees with /rates by 100x on some markets (recorded below as
// `overviewUnitCheck` and in docs/PHOENIX_FEEDBACK.md), and with the market's own max funding cap.
// Writes evidence/funding-7d.json. Usage: node scripts/measure-funding.mjs [thresholdAprPct=100]
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";

const THRESHOLD_APR_PCT = Number(process.argv[2] ?? 100);
const HOURS_PER_YEAR = 8760;
const px = createPhoenixRest({ timeoutMs: 15_000, retries: 5 });

const marketsRes = await px.markets();
const markets = marketsRes.body.markets ?? marketsRes.body;

const pool = async (items, n, fn) => {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
};

let first = Infinity, last = -Infinity;
const measure = async (m) => {
  try {
    const r = await px.fundingRates(m.symbol);
    const pts = r.body.rates.map((p) => ({ t: p.timestamp, pctPerHour: Number(p.fundingRatePercentage) }));
    for (const p of pts) { first = Math.min(first, p.t); last = Math.max(last, p.t); }
    const hot = pts.filter((p) => Math.abs(p.pctPerHour * HOURS_PER_YEAR) > THRESHOLD_APR_PCT);
    const peak = pts.reduce((a, p) => (Math.abs(p.pctPerHour) > Math.abs(a?.pctPerHour ?? 0) ? p : a), null);
    const capPctPerHour = m.maxFundingRatePerIntervalPercentage ?? null;
    return {
      _pts: pts,
      symbol: m.symbol, assetClass: m.metadata?.assetClass ?? null, hours: pts.length, hotHours: hot.length,
      peakPctPerHour: peak?.pctPerHour ?? null, peakAprPct: peak ? Math.round(peak.pctPerHour * HOURS_PER_YEAR * 10) / 10 : null,
      peakAt: peak ? new Date(peak.t * 1000).toISOString() : null, capPctPerHour,
      peakWithinCap: capPctPerHour == null || peak == null ? null : Math.abs(peak.pctPerHour) <= capPctPerHour + 1e-9,
    };
  } catch (e) {
    return { symbol: m.symbol, error: e.message };
  }
};
const rows = await pool(markets, 2, measure);
// Rate-limited (HTTP 429) markets get a slow sequential second pass.
for (let k = 0; k < rows.length; k++) {
  if (!rows[k].error) continue;
  await new Promise((r) => setTimeout(r, 1500));
  rows[k] = await measure(markets[k]);
}

// Unit check, all markets: GET /v1/funding/overview `fundingRate` vs /rates `fundingRatePercentage` at the same timestamp.
const overviewUnitCheck = { at: new Date().toISOString(), byTickSize: {}, byBaseLotsDecimals: {}, rows: [] };
try {
  const ov = await px.fundingOverview();
  const bySym = new Map(ov.body.series.map((s) => [s.symbol, s.points]));
  for (let k = 0; k < markets.length; k++) {
    const m = markets[k], row = rows[k];
    const ovPts = bySym.get(m.symbol) ?? [];
    if (!row?._pts || !ovPts.length) continue;
    const rtByT = new Map(row._pts.map((p) => [p.t, p.pctPerHour]));
    const pair = [...ovPts].reverse().find((p) => rtByT.has(p.timestamp) && rtByT.get(p.timestamp) !== 0);
    if (!pair) continue;
    const ratio = Number(pair.fundingRate) / rtByT.get(pair.timestamp);
    const bucket = Math.abs(ratio - 100) < 2 ? "x100" : Math.abs(ratio - 1) < 0.05 ? "x1" : "other";
    overviewUnitCheck.rows.push({ symbol: m.symbol, timestamp: pair.timestamp, overview: Number(pair.fundingRate), rates: rtByT.get(pair.timestamp), ratio: Math.round(ratio * 1000) / 1000, bucket, tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals });
    for (const [key, v] of [["byTickSize", m.tickSize], ["byBaseLotsDecimals", m.baseLotsDecimals]]) {
      const g = (overviewUnitCheck[key][v] ??= { x100: 0, x1: 0, other: 0 });
      g[bucket]++;
    }
  }
} catch (e) {
  overviewUnitCheck.error = e.message;
}

const ok = rows.filter((x) => !x.error);
const out = {
  source: "GET /v1/funding/{symbol}/rates for every market in GET /v1/view/exchange/markets",
  fetchedAt: new Date().toISOString(), thresholdAprPct: THRESHOLD_APR_PCT, unit: "fundingRatePercentage = percent per 1-hour interval; APR = x 8760",
  window: { from: new Date(first * 1000).toISOString(), to: new Date(last * 1000).toISOString() },
  markets: markets.length, marketsMeasured: ok.length, errors: rows.filter((x) => x.error).map((x) => x.symbol),
  marketsWithAnyHotHour: ok.filter((x) => x.hotHours > 0).length,
  hotHours: ok.reduce((a, x) => a + x.hotHours, 0), totalHours: ok.reduce((a, x) => a + x.hours, 0),
  peaksOutsideMarketCap: ok.filter((x) => x.peakWithinCap === false).map((x) => x.symbol),
  top10ByPeak: [...ok].sort((a, b) => Math.abs(b.peakPctPerHour) - Math.abs(a.peakPctPerHour)).slice(0, 10),
  overviewUnitCheck,
  perMarket: rows.map(({ _pts, ...r }) => r),
};
mkdirSync(new URL("../evidence/", import.meta.url), { recursive: true });
writeFileSync(new URL("../evidence/funding-7d.json", import.meta.url), JSON.stringify(out) + "\n");
const { perMarket, ...head } = out;
console.log(JSON.stringify({ ...head, top10ByPeak: head.top10ByPeak.map((x) => `${x.symbol} ${x.peakAprPct}%/yr (${x.peakPctPerHour}%/h, cap ${x.capPctPerHour})`) }, null, 1));
