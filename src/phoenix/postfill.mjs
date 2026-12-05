// Tier B, after a fill: Phoenix's OWN liquidation numbers for the position that now exists on mainnet.
// Why: for an account whose isolated subaccount does not exist yet, POST /v1/ix/place-isolated-market-order-enhanced
// returns the instructions but no estimatedLiquidationPriceUsd (measured 2026-12-05, every request shape; see
// docs/PHOENIX_FEEDBACK.md). Reins then checks Phoenix's numbers right after the fill instead, from two sources:
//   1. GET /v1/trader/state/{authority}: snapshot.subaccounts[i].margin.positions[symbol].liquidationPrice (Phoenix's
//      server, computed at the snapshot's slot)
//   2. Hawkeye viewLiquidationPrice (Phoenix's read-only on-chain view program, run with simulateTransaction: no tx)
// A position whose Phoenix liquidation sits under the user's floor is closed at once (see plan.mjs).
import { ticksToUsdWithMarketParams } from "@ellipsis-labs/rise";
import { ReinsUnavailable } from "./facts.mjs";

const num = (x) => (x == null || x === "" ? null : Number(x));
const ui = (amt) => (amt && amt.ui != null ? Number(amt.ui) : amt && amt.value != null && amt.decimals != null ? Number(amt.value) / 10 ** amt.decimals : null);

// Every non-zero position in the trader state, with the subaccount it sits in and Phoenix's liquidation price.
export const positionsFromState = (body) => {
  const subs = body?.snapshot?.subaccounts;
  if (!Array.isArray(subs)) throw new ReinsUnavailable("/v1/trader/state", 200, "no snapshot.subaccounts in the trader state");
  const out = [];
  for (const s of subs) for (const p of s.positions ?? []) {
    const lots = num(p.basePositionLots);
    if (!Number.isFinite(lots)) throw new ReinsUnavailable("/v1/trader/state", 200, `unreadable basePositionLots for ${p.symbol}`);
    if (lots === 0) continue;
    const m = s.margin?.positions?.[p.symbol] ?? null;
    out.push({
      symbol: p.symbol, subaccountIndex: s.subaccountIndex, basePositionLots: lots,
      entryPriceUsd: num(p.entryPriceUsd), liquidationPriceUsd: m ? ui(m.liquidationPrice) : null,
      positionValueUsd: m ? ui(m.positionValue) : null, subaccountCollateralUsd: num(s.collateral) != null ? num(s.collateral) / 1e6 : null,
      marginError: s.marginError ?? null,
    });
  }
  return out;
};

// Count of resting orders and triggers anywhere on the account (Reins' own orders are market orders and never rest).
export const restingFromState = (body) => {
  let orders = 0, triggers = 0;
  for (const s of body?.snapshot?.subaccounts ?? []) { orders += (s.orders ?? []).length; triggers += (s.triggers ?? []).length; }
  return { orders, triggers };
};

export const readState = async (px, authority) => {
  try {
    return (await px.traderState(authority, { fresh: true })).body;
  } catch (e) {
    throw new ReinsUnavailable(`/v1/trader/state/${authority}`, e?.status, e?.body?.message ?? e?.message);
  }
};

// Hawkeye's view of one position. Returns null fields (never throws) so the receipt records what Hawkeye said.
export const hawkeyeLiquidation = async ({ rpcUrl, authority, pdaIndex = 0, subaccountIndex, symbol, market }) => {
  try {
    const { createPhoenixClient } = await import("@ellipsis-labs/rise");
    const client = createPhoenixClient({ rpcUrl, ws: false });
    try {
      const r = await client.rpc.hawkeye.viewLiquidationPrice({ authority, traderPdaIndex: pdaIndex, traderSubaccountIndex: subaccountIndex, symbol });
      const d = r?.returnData?.decoded;
      if (r?.err || !d) return { source: "hawkeye viewLiquidationPrice (simulateTransaction)", ok: false, err: r?.err ? String(JSON.stringify(r.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))) : "no return data" };
      const toUsd = (t) => Number(ticksToUsdWithMarketParams(t, { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals }));
      return { source: "hawkeye viewLiquidationPrice (simulateTransaction)", ok: true, status: d.status?.label ?? d.status, side: d.side?.label ?? d.side, liquidationPriceUsd: toUsd(d.liquidationPriceTicks), markPriceUsd: toUsd(d.markPriceTicks), liquidationPriceTicks: String(d.liquidationPriceTicks) };
    } finally {
      client.dispose?.();
    }
  } catch (e) {
    return { source: "hawkeye viewLiquidationPrice (simulateTransaction)", ok: false, err: String(e?.message ?? e).slice(0, 300) };
  }
};

export const distancePct = (markUsd, liqUsd) => (Number.isFinite(markUsd) && Number.isFinite(liqUsd) && markUsd > 0 ? (Math.abs(markUsd - liqUsd) / markUsd) * 100 : null);
