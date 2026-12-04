#!/usr/bin/env node
// G1: every keyless Phoenix read the guard needs, called live against mainnet. Writes one evidence file per call to
// evidence/phoenix-probes/<name>.json (url, HTTP status, fetchedAt, latency, PASS/FAIL, body — trimmed when large).
// Usage: node scripts/spike-reads.mjs [EQUITY_SYMBOL=TSLA] [CRYPTO_SYMBOL=SOL]
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";

const [EQ = "TSLA", CR = "SOL"] = process.argv.slice(2);
const OUT = new URL("../evidence/phoenix-probes/", import.meta.url);
mkdirSync(OUT, { recursive: true });
const px = createPhoenixRest();

const slimMarket = (m) => ({
  symbol: m.symbol, marketStatus: m.marketStatus, assetClass: m.metadata?.assetClass, isolatedOnly: m.isolatedOnly,
  takerFee: m.takerFee, makerFee: m.makerFee, tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals,
  leverageTiers: m.leverageTiers, riskFactors: m.riskFactors, calendar: m.metadata?.calendar ?? null,
  earningsDatesV2: m.metadata?.earningsDatesV2 ?? null, commodityMetadata: m.commodityMetadata ?? null,
});

const probes = [
  ["exchange-status", () => px.exchangeStatus(), (b) => typeof b?.gated === "boolean", (b) => b],
  ["exchange-markets", () => px.markets(), (b) => Array.isArray(b?.markets ?? b) && (b.markets ?? b).length > 0,
    (b) => { const ms = b.markets ?? b; return { trimmed: "one row per market, risk fields only", count: ms.length, markets: ms.map(slimMarket) }; }],
  [`market-${CR}`, () => px.market(CR), (b) => b?.symbol === CR && b.leverageTiers?.length > 0, (b) => b],
  [`market-${EQ}`, () => px.market(EQ), (b) => b?.symbol === EQ && b.metadata?.calendar?.id, (b) => b],
  [`market-calendar-${EQ}`, () => px.marketCalendar(EQ), (b) => typeof b?.rawJson === "string",
    (b) => ({ ...b, rawJson: undefined, calendar: JSON.parse(b.rawJson) })],
  [`next-calendar-transition-${EQ}`, () => px.nextCalendarTransition(EQ), (b) => !!b?.currentState && !!b?.utcNextTransition, (b) => b],
  [`funding-rates-${CR}`, () => px.fundingRates(CR), (b) => Array.isArray(b?.rates) && b.rates.length > 0, (b) => b],
  [`funding-overview-${EQ}`, () => px.fundingOverview(EQ), (b) => !!b, (b) => b],
  [`orderbook-${CR}`, () => px.orderbook(CR), (b) => b?.bids?.length > 0 && b?.asks?.length > 0,
    (b) => ({ ...b, bids: b.bids.slice(0, 10), asks: b.asks.slice(0, 10), trimmed: "top 10 levels per side", levels: { bids: b.bids.length, asks: b.asks.length } })],
  ["markets-stats-latest", () => px.statsLatest(), (b) => Array.isArray(b?.markets) && b.markets.length > 0, (b) => b],
  ["trader-capabilities", () => px.traderCapabilities(), (b) => Array.isArray(b?.capabilities), (b) => b],
];

let failed = 0;
for (const [name, run, ok, keep] of probes) {
  let row;
  try {
    const r = await run();
    const pass = !!ok(r.body);
    row = { probe: name, pass, method: r.method, url: r.url, status: r.status, fetchedAt: r.fetchedAt, ms: r.ms, body: keep(r.body) };
  } catch (e) {
    row = { probe: name, pass: false, error: e.message, status: e.status ?? null, fetchedAt: new Date().toISOString() };
  }
  if (!row.pass) failed++;
  { const s = JSON.stringify(row, null, 1); writeFileSync(new URL(`${name}.json`, OUT), (s.length > 60000 ? JSON.stringify(row) : s) + "\n"); }
  console.log(`${row.pass ? "PASS" : "FAIL"} ${name.padEnd(34)} ${row.status ?? "-"} ${row.ms ?? "-"}ms ${row.url ?? row.error}`);
}
console.log(`${probes.length - failed}/${probes.length} reads PASS`);
process.exit(failed ? 1 : 0);
