// Tier B: the position Reins' account already holds in a market, read from Phoenix (GET /v1/trader/state/{authority}).
// Snapshot rows carry SIGNED basePositionLots per symbol per subaccount (OpenAPI TraderStatePositionRow). Reins trades
// isolated subaccounts, which do NOT net against each other, so exposure is summed per direction (gross long, gross
// short) and valued at the live mark. Any failure throws: the plan then refuses (reins-unavailable) instead of
// treating an unreadable account as flat.
import { ReinsUnavailable } from "./facts.mjs";

export const positionUsdFromState = (body, symbol, facts) => {
  const subs = body?.snapshot?.subaccounts;
  if (!Array.isArray(subs)) throw new ReinsUnavailable("/v1/trader/state", 200, "no snapshot.subaccounts in the trader state");
  let long = 0, short = 0;
  for (const s of subs) for (const p of s.positions ?? []) {
    if (p.symbol !== symbol) continue;
    const l = Number(p.basePositionLots);
    if (!Number.isFinite(l)) throw new ReinsUnavailable("/v1/trader/state", 200, `unreadable basePositionLots for ${symbol}`);
    if (l > 0) long += l; else short -= l;
  }
  const usd = (lots) => (lots / 10 ** facts.baseLotsDecimals) * facts.markPriceUsd;
  return { longUsd: usd(long), shortUsd: usd(short) };
};

// Gross USD the account holds across EVERY market (long + short), valued at Phoenix's latest marks: the Tier B
// budget in TIER_B_OK is a total, not a per-market cap. A position Reins cannot price fails closed.
export const accountGrossUsd = (body, symbol, facts, { markets = [], stats = [] } = {}) => {
  let total = 0;
  for (const s of body.snapshot.subaccounts) for (const p of s.positions ?? []) {
    const l = Math.abs(Number(p.basePositionLots));
    if (!Number.isFinite(l)) throw new ReinsUnavailable("/v1/trader/state", 200, `unreadable basePositionLots for ${p.symbol}`);
    if (l === 0) continue;
    if (p.symbol === symbol) { total += (l / 10 ** facts.baseLotsDecimals) * facts.markPriceUsd; continue; }
    const dec = markets.find((m) => m.symbol === p.symbol)?.baseLotsDecimals;
    const mark = Number(stats.find((m) => m.symbol === p.symbol)?.mark_price);
    if (!Number.isInteger(dec) || !(mark > 0)) throw new ReinsUnavailable("/v1/markets/stats/latest", 200, `cannot value the open ${p.symbol} position (no mark or lot size)`);
    total += (l / 10 ** dec) * mark;
  }
  return total;
};

export const readPositionUsd = async (px, authority, symbol, facts) => {
  let r;
  try {
    r = await px.traderState(authority, { fresh: true });
  } catch (e) {
    throw new ReinsUnavailable(`/v1/trader/state/${authority}`, e?.status, e?.body?.message ?? e?.message);
  }
  const own = positionUsdFromState(r.body, symbol, facts);
  let markets, stats;
  try {
    [markets, stats] = await Promise.all([px.markets(), px.statsLatest()]);
  } catch (e) {
    throw new ReinsUnavailable("/v1/markets/stats/latest", e?.status, e?.message);
  }
  return { ...own, accountUsd: accountGrossUsd(r.body, symbol, facts, { markets: markets.body ?? [], stats: stats.body?.markets ?? [] }) };
};
