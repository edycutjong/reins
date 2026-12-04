// Tier A liquidation: Phoenix's own margin engine (Rise SDK createMarginCalculator) run locally on a HYPOTHETICAL
// isolated account — collateral and one simulated fill — priced from live REST market params. No account, no key.
import { createMarginCalculator, priceUsdToTicksWithMarketParams, baseUnitsToBaseLotsWithMarketParams, usdToQuoteLots, QUOTE_LOTS_PER_USD } from "@ellipsis-labs/rise";

const bps = (v, fallback) => String(v ?? fallback);

// REST `/v1/view/exchange/market/{symbol}` body + a mark price (USD) -> Rise MarketParams (mapping from Phoenix docs,
// "Margin calculator" TypeScript example).
export const marketParamsFromRest = (m, markPriceUsd) => ({
  symbol: m.symbol,
  assetId: m.assetId,
  markPriceTicks: priceUsdToTicksWithMarketParams(markPriceUsd, { tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals }).toString(),
  tickSize: String(m.tickSize),
  baseLotDecimals: m.baseLotsDecimals,
  leverageTiers: m.leverageTiers.map((t) => ({ upperBoundSize: String(t.maxSizeBaseLots), maxLeverage: String(t.maxLeverage), limitOrderRiskFactorBps: String(t.limitOrderRiskFactorBps ?? t.limitOrderRiskFactor) })),
  riskFactors: {
    maintenanceMarginFactorBps: bps(m.riskFactors.maintenanceBps, m.riskFactors.maintenance),
    backstopMarginFactorBps: bps(m.riskFactors.backstopBps, m.riskFactors.backstop),
    highRiskMarginFactorBps: bps(m.riskFactors.highRiskBps, m.riskFactors.highRisk),
  },
  cancelOrderRiskFactorBps: bps(m.riskFactors.cancelOrderBps, m.riskFactors.cancelOrder),
  upnlRiskFactor: bps(m.riskFactors.upnlBps, m.riskFactors.upnl),
  upnlRiskFactorForWithdrawals: bps(m.riskFactors.upnlForWithdrawalsBps, m.riskFactors.upnlForWithdrawals),
  isolatedOnly: m.isolatedOnly,
});

// Hypothetical isolated position: `collateralUsd` margin in a fresh subaccount, then a fill of `notionalUsd` at `priceUsd`.
// Returns Phoenix's own liquidation price for that state, and the distance from the fill price.
export const hypotheticalLiquidation = ({ market, markPriceUsd, side, notionalUsd, collateralUsd, priceUsd = markPriceUsd, takerFee = market.takerFee }) => {
  const params = marketParamsFromRest(market, markPriceUsd);
  const calc = createMarginCalculator([params]);
  const sizeUnits = notionalUsd / priceUsd;
  const baseLots = baseUnitsToBaseLotsWithMarketParams(sizeUnits, { baseLotsDecimals: market.baseLotsDecimals });
  const priceTicks = priceUsdToTicksWithMarketParams(priceUsd, { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals });
  const feeQuoteLots = BigInt(Math.round(notionalUsd * (takerFee ?? 0) * Number(QUOTE_LOTS_PER_USD)));
  const subaccount = { subaccountIndex: 1, collateralBalanceQuoteLots: usdToQuoteLots(collateralUsd).toString(), markets: [] };
  const r = calc.simulatePositionFill({ subaccount, symbol: market.symbol, side, baseLots: baseLots.toString(), priceTicks: priceTicks.toString(), feeQuoteLots: feeQuoteLots.toString(), marginMode: "isolated" });
  const liq = r.liquidationPrice?.liquidationPriceUsd ?? null;
  return {
    source: "Rise SDK createMarginCalculator().simulatePositionFill (local, hypothetical isolated account)",
    symbol: market.symbol, side, notionalUsd, collateralUsd, leverage: notionalUsd / collateralUsd, fillPriceUsd: r.priceUsd,
    baseLots: baseLots.toString(), feeUsd: Number(feeQuoteLots) / Number(QUOTE_LOTS_PER_USD),
    liquidationPriceUsd: liq,
    liquidationDistancePct: liq == null ? null : (Math.abs(r.priceUsd - liq) / r.priceUsd) * 100,
  };
};
