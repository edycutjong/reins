import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { hypotheticalLiquidation, marketParamsFromRest } from "../src/phoenix/margin.mjs";

// Captured live from GET /v1/view/exchange/market/SOL on 2026-12-05 (scripts/spike-reads.mjs).
const SOL = JSON.parse(readFileSync(new URL("./fixtures/market-SOL.json", import.meta.url)));
const MARK = 56.6;

// Closed form for an isolated long with only quote collateral: liquidation when equity = maintenance margin.
// equity(p) = C - fee + q (p - P);  maintenance(p) = q p / maxLev * maintenanceFactor  ->  solve for p.
const closedFormLong = ({ collateralUsd, feeUsd, q }) => {
  const maxLev = SOL.leverageTiers[0].maxLeverage;
  const mmRate = (1 / maxLev) * (SOL.riskFactors.maintenanceBps / 10_000);
  return (q * MARK - (collateralUsd - feeUsd)) / (q * (1 - mmRate));
};

describe("Tier A liquidation from Phoenix's own margin engine (hypothetical account)", () => {
  it("maps REST market fields to Rise MarketParams", () => {
    const p = marketParamsFromRest(SOL, MARK);
    expect(p.riskFactors.maintenanceMarginFactorBps).toBe("5000");
    expect(p.leverageTiers[0].maxLeverage).toBe("25");
    expect(p.isolatedOnly).toBe(false);
  });

  for (const [notionalUsd, collateralUsd] of [[500, 50], [250, 50], [500, 20]]) {
    it(`SOL long $${notionalUsd} on $${collateralUsd}: SDK liquidation matches the closed form`, () => {
      const r = hypotheticalLiquidation({ market: SOL, markPriceUsd: MARK, side: "bid", notionalUsd, collateralUsd });
      const q = Number(r.baseLots) / 10 ** SOL.baseLotsDecimals;
      const expected = closedFormLong({ collateralUsd, feeUsd: r.feeUsd, q });
      expect(r.liquidationPriceUsd).not.toBeNull();
      expect(Math.abs(r.liquidationPriceUsd - expected)).toBeLessThanOrEqual(0.011); // SDK rounds to the 0.01 tick
      expect(r.liquidationPriceUsd).toBeLessThan(MARK);
    });
  }

  it("10x sits under a 15% floor and 5x clears it (hero ladder rung 3 arithmetic)", () => {
    const at10 = hypotheticalLiquidation({ market: SOL, markPriceUsd: MARK, side: "bid", notionalUsd: 500, collateralUsd: 50 });
    const at5 = hypotheticalLiquidation({ market: SOL, markPriceUsd: MARK, side: "bid", notionalUsd: 250, collateralUsd: 50 });
    expect(at10.liquidationDistancePct).toBeLessThan(15);
    expect(at5.liquidationDistancePct).toBeGreaterThan(15);
  });

  it("a short liquidates above the fill price", () => {
    const r = hypotheticalLiquidation({ market: SOL, markPriceUsd: MARK, side: "ask", notionalUsd: 500, collateralUsd: 50 });
    expect(r.liquidationPriceUsd).toBeGreaterThan(MARK);
  });
});
