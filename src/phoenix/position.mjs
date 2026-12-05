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

export const readPositionUsd = async (px, authority, symbol, facts) => {
  let r;
  try {
    r = await px.traderState(authority, { fresh: true });
  } catch (e) {
    throw new ReinsUnavailable(`/v1/trader/state/${authority}`, e?.status, e?.body?.message ?? e?.message);
  }
  return positionUsdFromState(r.body, symbol, facts);
};
