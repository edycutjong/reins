#!/usr/bin/env node
// a10: liquidation distance for the demo tickets, from Phoenix's own margin engine (Rise createMarginCalculator) on a
// HYPOTHETICAL isolated account, priced at the live mark. Writes evidence/liquidation-demo.json.
// Usage: node scripts/measure-liq.mjs [SYMBOL=SOL ...]
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";
import { hypotheticalLiquidation } from "../src/phoenix/margin.mjs";

const symbols = process.argv.slice(2).length ? process.argv.slice(2) : ["SOL", "TSLA"];
const TICKETS = [ // collateral fixed at $50; leverage = notional / collateral
  { leverage: 25, notionalUsd: 1250 }, { leverage: 10, notionalUsd: 500 }, { leverage: 5, notionalUsd: 250 }, { leverage: 2, notionalUsd: 100 },
];
const px = createPhoenixRest();
const rows = [];
for (const symbol of symbols) {
  const [m, mark] = await Promise.all([px.market(symbol), px.markPrice(symbol)]);
  const markPriceUsd = mark.body.markPrice.price;
  const maxLev = m.body.leverageTiers[0].maxLeverage;
  for (const t of TICKETS) {
    for (const side of ["bid", "ask"]) {
      if (t.leverage > maxLev) { rows.push({ symbol, side, ...t, collateralUsd: 50, skipped: `above ${symbol} tier-1 max leverage ${maxLev}x` }); continue; }
      const r = hypotheticalLiquidation({ market: m.body, markPriceUsd, side, notionalUsd: t.notionalUsd, collateralUsd: 50 });
      rows.push({ ...r, markPriceUsd, markFetchedAt: mark.fetchedAt, marketFetchedAt: m.fetchedAt, liquidationDistancePct: Math.round(r.liquidationDistancePct * 100) / 100 });
    }
  }
}
const out = { label: "Tier A — local calculation on a hypothetical account (Rise SDK margin engine, live mark); not a trade", generatedAt: new Date().toISOString(), rows };
mkdirSync(new URL("../evidence/", import.meta.url), { recursive: true });
writeFileSync(new URL("../evidence/liquidation-demo.json", import.meta.url), JSON.stringify(out, null, 1) + "\n");
for (const r of rows) console.log(r.skipped ? `${r.symbol} ${r.side} ${r.leverage}x: ${r.skipped}` : `${r.symbol} ${r.side} $${r.notionalUsd} @${r.leverage}x mark ${r.markPriceUsd}: liq ${r.liquidationPriceUsd} (${r.liquidationDistancePct}% away)`);
