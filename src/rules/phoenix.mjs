// Phoenix-native rules. Pure functions of (facts, order, assessment, policy, context): no I/O, no clock reads
// except ctx.now. Each violation names the rule, the Phoenix field (and endpoint) it read, the value, the limit,
// one plain sentence, and how it can be fixed (`fix`: size | market | wait | none) — fits.mjs uses `fix`.
import { marketAllowed } from "../policy.mjs";

const EP = {
  status: "/v1/view/exchange/status",
  market: (s) => `/v1/view/exchange/market/${s}`,
  transition: (s) => `/v1/market/${s}/next-market-calendar-transition`,
  funding: (s) => `/v1/funding/${s}/rates`,
  book: (s) => `/v1/view/orderbook/${s}`,
};
const r2 = (x) => (x == null ? x : Math.round(x * 100) / 100);
const usd = (x) => `$${r2(x).toLocaleString("en-US")}`;
const v = (rule, o) => ({ rule, ...o });

// Earnings instant for a Phoenix earningsDatesV2 row: amc (after the US close) -> 21:00 UTC that date, bmo (before the
// open) -> 13:00 UTC, otherwise the END of that UTC day (a same-day report with no time still counts). Approximate to
// the hour; the window is counted in days.
export const earningsInstant = ({ date, time }) => new Date(`${date}T${time === "amc" ? "21:00:00" : time === "bmo" ? "13:00:00" : "23:59:59"}Z`);

export const RULES = [
  // Exchange / market state (Phoenix says no new risk)
  ({ facts }) => facts.exchange.runningState !== "active" &&
    v("exchangeNotActive", { field: "runningState", source: EP.status, value: facts.exchange.runningState, limit: "active", fix: "wait", detail: `Phoenix exchange runningState is ${facts.exchange.runningState}, not active` }),
  ({ facts }) => facts.marketStatus !== "active" &&
    v("marketNotActive", { field: "marketStatus", source: EP.market(facts.symbol), value: facts.marketStatus, limit: "active", fix: "market", detail: `${facts.symbol} marketStatus is ${facts.marketStatus} on Phoenix` }),
  // Allow-list (user)
  ({ facts, policy }) => !marketAllowed(policy, facts.symbol) &&
    v("allowedMarkets", { field: "symbol", source: "policy", value: facts.symbol, limit: policy.allowedMarkets.join(","), fix: "market", detail: `${facts.symbol} is not on your allowed list (${policy.allowedMarkets.join(", ")})` }),
  // N8a calendar: closed now
  ({ facts, policy }) => policy.blockWhenMarketClosed && facts.calendar.configured && facts.calendar.currentState !== "open" &&
    v("marketClosed", {
      field: "currentState", source: EP.transition(facts.symbol), value: facts.calendar.currentState, limit: "open", fix: "market",
      utcNextTransition: facts.calendar.utcNextTransition, nextMarketState: facts.calendar.nextMarketState, session: facts.calendar.session?.mode ?? null,
      detail: `${facts.symbol}'s Phoenix calendar (${facts.calendar.calendarId}) says currentState=${facts.calendar.currentState}` +
        (facts.calendar.session?.mode === "INTERNAL" ? " (session INTERNAL: the external market is shut and Phoenix is pricing it internally)" : "") +
        ` until ${facts.calendar.utcNextTransition} (then ${facts.calendar.nextMarketState})`,
    }),
  // N8a calendar: about to close
  ({ facts, policy, now }) => {
    const c = facts.calendar;
    if (!c.configured || c.currentState !== "open" || c.nextMarketState === "open") return false;
    const mins = c.utcNextTransition ? (new Date(c.utcNextTransition) - now) / 60000 : NaN; // new Date(null) is epoch 0, not NaN
    if (!Number.isFinite(mins)) return v("calendarUnknown", { field: "utcNextTransition", source: EP.transition(facts.symbol), value: c.utcNextTransition ?? null, limit: "a transition time", fix: "wait", detail: `Phoenix gave no usable next transition time for ${facts.symbol}; Reins cannot tell how long the market stays open` });
    if (mins < 0) return v("calendarUnknown", { field: "utcNextTransition", source: EP.transition(facts.symbol), value: c.utcNextTransition, limit: "a future transition", fix: "wait", detail: `Phoenix's next transition for ${facts.symbol} (${c.utcNextTransition}) is already in the past; the calendar answer is stale` });
    return mins < policy.minMinutesToCloseTransition &&
      v("closeTransitionSoon", { field: "utcNextTransition", source: EP.transition(facts.symbol), value: c.utcNextTransition, minutesLeft: r2(mins), limit: `≥ ${policy.minMinutesToCloseTransition} min`, fix: "market", detail: `${facts.symbol} moves from open to ${c.nextMarketState} in ${Math.floor(mins)} min (${c.utcNextTransition}); your policy wants at least ${policy.minMinutesToCloseTransition} min` });
  },
  // N8b earnings window
  ({ facts, policy, now }) => {
    if (!policy.earningsWindowDays) return false;
    const horizon = now.getTime() + policy.earningsWindowDays * 86_400_000;
    const bad = facts.earningsDates.find((e) => !Number.isFinite(earningsInstant(e).getTime()));
    if (bad) return v("earningsUnknown", { field: "metadata.earningsDatesV2", source: EP.market(facts.symbol), value: String(bad.date), limit: "YYYY-MM-DD", fix: "wait", detail: `Phoenix lists an earnings date Reins cannot read (${bad.date}) for ${facts.symbol}` });
    const hit = facts.earningsDates.find((e) => { const t = earningsInstant(e).getTime(); return t >= now.getTime() && t <= horizon; });
    return hit && v("earningsWindow", { field: "metadata.earningsDatesV2", source: EP.market(facts.symbol), value: `${hit.date}${hit.time ? ` ${hit.time}` : ""}`, limit: `none within ${policy.earningsWindowDays} d`, fix: "market", detail: `${facts.symbol} reports earnings ${hit.date}${hit.time ? ` (${hit.time})` : ""}, inside your ${policy.earningsWindowDays}-day window` });
  },
  // User leverage cap
  ({ facts, order, policy }) => order.leverage > policy.maxLeverage &&
    v("maxLeverage", { field: "leverage", source: "policy", value: order.leverage, limit: policy.maxLeverage, phoenixTier1Max: facts.maxLeverage, fix: "size", detail: `${order.leverage}× is above your ${policy.maxLeverage}× cap (Phoenix allows up to ${facts.maxLeverage}× on ${facts.symbol}'s first tier)` }),
  // N8c Phoenix leverage tier for this size
  ({ facts, order, a }) => (a.tier.index === -1 || !(order.leverage <= a.tier.maxLeverage)) &&
    v("leverageTier", {
      field: "leverageTiers", source: EP.market(facts.symbol), value: order.leverage, limit: a.tier.index === -1 ? `size ≤ ${a.tier.maxSizeBaseLots} base lots` : a.tier.maxLeverage, sizeBaseLots: a.positionAfterLots, tier: a.tier.index, fix: "size",
      detail: a.tier.index === -1 ? `a ${a.positionAfterLots}-lot position is beyond Phoenix's last ${facts.symbol} leverage tier (${a.tier.maxSizeBaseLots} lots)` : `Phoenix's tier ${a.tier.index + 1} for a ${a.positionAfterLots}-lot ${facts.symbol} position allows ${a.tier.maxLeverage}×, not ${order.leverage}×`,
    }),
  // Phoenix open-interest cap (the exchange would reject it anyway; say so before a tx exists)
  ({ facts }) => (facts.openInterestCapBaseLots == null || facts.openInterestBaseLots == null) &&
    v("openInterestUnknown", { field: "openInterestCapBaseLots", source: EP.market(facts.symbol), value: null, limit: "a cap", fix: "wait", detail: `Phoenix returned no open-interest cap or current open interest for ${facts.symbol}; Reins does not assume either` }),
  ({ facts, a }) => facts.openInterestCapBaseLots != null && facts.openInterestBaseLots != null && !(facts.openInterestBaseLots + a.sizeBaseLots <= facts.openInterestCapBaseLots) &&
    v("openInterestCap", { field: "openInterestCapBaseLots", source: EP.market(facts.symbol), value: facts.openInterestBaseLots + a.sizeBaseLots, limit: facts.openInterestCapBaseLots, fix: "size", detail: `${facts.symbol} open interest would reach ${facts.openInterestBaseLots + a.sizeBaseLots} lots, over Phoenix's cap of ${facts.openInterestCapBaseLots}` }),
  // N8d funding against the side
  ({ facts, order, policy }) => {
    const f = facts.funding;
    if (!f) return v("fundingUnknown", { field: "rates", source: EP.funding(facts.symbol), value: null, limit: "a funding rate", fix: "wait", detail: `Phoenix returned no funding rate for ${facts.symbol}; Reins does not guess it` });
    const against = (order.side === "long" && f.annualisedPct > 0) || (order.side === "short" && f.annualisedPct < 0);
    const mag = Math.abs(f.annualisedPct);
    return against && mag > policy.maxAnnualisedFundingAgainstPct &&
      v("fundingAgainst", { field: "rates[-1].fundingRatePercentage", source: EP.funding(facts.symbol), value: `${r2(mag)} %/yr`, ratePctPerInterval: f.ratePctPerInterval, at: f.at, limit: `≤ ${policy.maxAnnualisedFundingAgainstPct} %/yr`, fix: "market", detail: `${facts.symbol} funding is ${f.ratePctPerInterval} % per ${f.intervalSeconds / 3600} h (${f.payer}) = ${r2(mag)} %/yr against a ${order.side}, above your ${policy.maxAnnualisedFundingAgainstPct} %/yr` });
  },
  // N8e margin mode: Reins always trades an isolated subaccount; a user may still refuse markets Phoenix runs cross-capable
  ({ facts, policy }) => !policy.allowCrossMarkets && !facts.isolatedOnly &&
    v("marginMode", { field: "isolatedOnly", source: EP.market(facts.symbol), value: false, limit: true, fix: "market", detail: `${facts.symbol} is a cross-margin market on Phoenix (isolatedOnly=false) and your policy allows isolated-only markets` }),
  // N8f carried caps
  ({ order, a, policy }) => a.positionAfterUsd > policy.maxNotionalUsd &&
    v("maxNotionalUsd", { field: "notionalUsd", source: "policy", value: r2(a.positionAfterUsd), limit: policy.maxNotionalUsd, fix: "size", detail: `the position this order leaves would be ${usd(a.positionAfterUsd)}, above your ${usd(policy.maxNotionalUsd)} cap per market` + (a.existingPositionUsd ? ` (with ${usd(a.existingPositionUsd)} ${order.side} already open)` : "") }),
  ({ facts, order, a, policy }) => {
    if (a.sizeBaseLots < 1) return v("belowLotSize", { field: "baseLotsDecimals", source: EP.market(facts.symbol), value: a.sizeUnits, limit: 10 ** -facts.baseLotsDecimals, fix: "none", detail: `the order is smaller than one ${facts.symbol} base lot (${10 ** -facts.baseLotsDecimals})` });
    if (a.liq.distancePct == null && a.liq.source === "error") return v("liquidationUnknown", { field: "liquidation", source: a.liq.source, value: null, limit: `≥ ${policy.minLiqDistancePct} %`, fix: "none", detail: `the liquidation estimate failed (${a.liq.error}); Reins refuses rather than guess` });
    // No liquidation price is believable only when the margin covers the whole position (≤ 1×); above that, refuse.
    if (a.liq.distancePct == null && order.leverage > 1) return v("liquidationUnknown", { field: "liquidationPriceUsd", source: a.liq.source, value: null, limit: `≥ ${policy.minLiqDistancePct} %`, fix: "none", detail: `the margin engine returned no liquidation price at ${order.leverage}×; Reins refuses rather than guess` });
    return a.liq.distancePct != null && a.liq.distancePct < policy.minLiqDistancePct &&
      v("minLiqDistancePct", { field: "liquidation distance % (from the estimated liquidation price)", source: a.liq.source, value: r2(a.liq.distancePct), liqPriceUsd: r2(a.liq.priceUsd), limit: policy.minLiqDistancePct, fix: "size", detail: `liquidation would sit ${r2(a.liq.distancePct)} % from the fill (${usd(a.liq.priceUsd)}), closer than your ${policy.minLiqDistancePct} % floor` });
  },
  ({ facts, a, policy }) => {
    if (!a.slippage.filled) return v("maxSlippageBps", { field: "orderbook", source: EP.book(facts.symbol), value: "beyond visible book", limit: policy.maxSlippageBps, fix: "size", detail: `${facts.symbol}'s visible Phoenix book (${a.slippage.levels} levels) cannot fill ${r2(a.sizeUnits)} units` });
    return !(a.slippage.slippageBps <= policy.maxSlippageBps) &&
      v("maxSlippageBps", { field: "orderbook", source: EP.book(facts.symbol), value: r2(a.slippage.slippageBps), limit: policy.maxSlippageBps, fix: "size", detail: `walking ${facts.symbol}'s live book fills at ${r2(a.slippage.slippageBps)} bps from mid, above your ${policy.maxSlippageBps} bps` });
  },
  ({ ordersToday, policy }) => ordersToday >= policy.dailyOrderCap &&
    v("dailyOrderCap", { field: "journal", source: "journal (placed orders, UTC day)", value: ordersToday, limit: policy.dailyOrderCap, fix: "wait", detail: `${ordersToday} orders already placed today (UTC), your cap is ${policy.dailyOrderCap}` }),
];

export const evaluate = (ctx) => RULES.map((rule) => rule(ctx)).filter(Boolean);

export const RULE_IDS = Object.freeze(["exchangeNotActive", "marketNotActive", "allowedMarkets", "marketClosed", "closeTransitionSoon", "earningsWindow", "maxLeverage", "leverageTier", "openInterestUnknown", "openInterestCap", "calendarUnknown", "earningsUnknown", "fundingUnknown", "fundingAgainst", "marginMode", "maxNotionalUsd", "belowLotSize", "liquidationUnknown", "minLiqDistancePct", "maxSlippageBps", "dailyOrderCap"]);
