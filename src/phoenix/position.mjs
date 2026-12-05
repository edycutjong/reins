// Tier B: the position Reins' account already holds in a market, read from Phoenix (GET /v1/trader/state/{authority}).
// Snapshot rows carry SIGNED basePositionLots per symbol per subaccount (OpenAPI TraderStatePositionRow). Summed over
// subaccounts and valued at the live mark → signed USD (+ long, − short). Any failure throws: the plan then refuses
// (reins-unavailable) instead of treating an unreadable account as flat.
import { ReinsUnavailable } from "./facts.mjs";

export const positionUsdFromState = (body, symbol, facts) => {
  const subs = body?.snapshot?.subaccounts;
  if (!Array.isArray(subs)) throw new ReinsUnavailable("/v1/trader/state", 200, "no snapshot.subaccounts in the trader state");
  let lots = 0;
  for (const s of subs) for (const p of s.positions ?? []) if (p.symbol === symbol) lots += Number(p.basePositionLots);
  if (!Number.isFinite(lots)) throw new ReinsUnavailable("/v1/trader/state", 200, `unreadable basePositionLots for ${symbol}`);
  return (lots / 10 ** facts.baseLotsDecimals) * facts.markPriceUsd;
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
