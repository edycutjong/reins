// "What fits": every refusal names the next safe action, computed by running the SAME rules on candidate orders,
// never guessed. Three shapes:
//   size    — same market, same margin at lower leverage, or same leverage at a smaller size (binary search,
//             then rounded DOWN to a human number and re-checked)
//   markets — the same ticket on other Phoenix markets that clear right now (live facts for each candidate); these are a
//             DIFFERENT asset (differentAsset: true), so a calendar/earnings refusal leads with `sameBet`: the same ticket on
//             the same market once the block has passed
//   none    — nothing an order change can fix (daily cap, exchange halted, Phoenix data missing), with the reason
// Every option carries `check`: the verdict the rules gave it on the facts it was checked against.
import { marketAllowed } from "./policy.mjs";

export const SIZE_FIXABLE = new Set(["maxLeverage", "leverageTier", "openInterestCap", "maxNotionalUsd", "minLiqDistancePct", "maxSlippageBps"]);
// Rules a smaller order at the SAME leverage can fix. Liquidation distance and leverage caps depend on leverage, not
// size: shrinking the size there only finds lot-rounding artefacts (measured: $1.16 at 10x "cleared"), so never offer it.
const NOTIONAL_DRIVEN = new Set(["maxNotionalUsd", "maxSlippageBps", "openInterestCap", "leverageTier"]);
const PREFERRED = ["SOL", "BTC", "ETH"]; // Solana's own market first

const round2 = (x) => Math.round(x * 100) / 100;
const humanLev = (l) => (l >= 2 ? Math.floor(l) : Math.floor(l * 10) / 10);
const humanUsd = (n) => (n >= 10 ? Math.floor(n) : Math.floor(n * 100) / 100);

// Largest x in [lo, hi] with ok(x) true, assuming ok is monotone (true below some threshold). null if ok(lo) fails.
const maxPassing = (lo, hi, ok, iters = 40) => {
  if (!ok(lo)) return null;
  if (ok(hi)) return hi;
  for (let i = 0; i < iters; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid; else hi = mid;
  }
  return lo;
};

// evalOrder(order) -> { violations, a } on fixed facts (no I/O). Returns up to two size options that clear.
export const sizeFits = (order, evalOrder, rules = []) => {
  const options = [];
  const clears = (o) => evalOrder(o).violations.length === 0;
  const margin = order.notionalUsd / order.leverage;
  // A: keep the margin, lower the leverage (notional = margin × L).
  // Search from 1x when the order is above it: at 0.1x a small ticket is under one lot and "fails" for that reason
  // alone (measured on Tier B: SOL $40 @10x -> $0.40 at 0.1x, under SOL's lot), which hid the real fit ($20 @5x).
  const lMax = maxPassing(order.leverage > 1 ? 1 : 0.1, order.leverage, (l) => clears({ ...order, leverage: l, notionalUsd: margin * l }));
  if (lMax != null) {
    let l = humanLev(lMax + 1e-9);
    while (l > 0 && !clears({ ...order, leverage: l, notionalUsd: round2(margin * l) })) l = humanLev(l - (l >= 2 ? 1 : 0.1));
    if (l > 0) {
      const o = { ...order, leverage: l, notionalUsd: round2(margin * l) };
      options.push({ strategy: "same margin, lower leverage", symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage, marginUsd: round2(margin), check: summarize(evalOrder(o)) });
    }
  }
  // B: keep the leverage, shrink the notional — only when every violation is notional-driven.
  if (!rules.length || !rules.every((r) => NOTIONAL_DRIVEN.has(r))) return options;
  const nMax = maxPassing(1, order.notionalUsd, (n) => clears({ ...order, notionalUsd: n }));
  if (nMax != null) {
    let n = humanUsd(nMax + 1e-6);
    while (n >= 1 && !clears({ ...order, notionalUsd: n })) n = humanUsd(n * 0.99);
    if (n >= 1 && !options.some((x) => x.leverage === order.leverage && x.notionalUsd === n)) {
      const o = { ...order, notionalUsd: n };
      options.push({ strategy: "same leverage, smaller size", symbol: o.symbol, side: o.side, notionalUsd: n, leverage: o.leverage, marginUsd: round2(n / o.leverage), check: summarize(evalOrder(o)) });
    }
  }
  return options;
};

export const summarize = ({ violations, a }) => ({
  verdict: violations.length ? "refused" : "cleared",
  rules: violations.map((x) => x.rule),
  liqDistancePct: a?.liq?.distancePct == null ? null : round2(a.liq.distancePct),
  slippageBps: a?.slippage?.slippageBps == null ? null : round2(a.slippage.slippageBps),
});

// Rank other markets to try for the same ticket. Calendar/funding/allow-list refusals look elsewhere; Solana's
// own market first, then the rest by Phoenix 24 h volume. `markets` = /v1/view/exchange/markets body,
// `stats` = /v1/markets/stats/latest body (optional).
export const rankCandidates = ({ markets, stats, policy, exclude, calendarRefusal }) => {
  const vol = new Map((stats?.markets ?? []).map((s) => [s.symbol, Number(s.day_volume_usd) || 0]));
  return markets
    .filter((m) => m.symbol !== exclude && m.marketStatus === "active" && marketAllowed(policy, m.symbol))
    .map((m) => ({ symbol: m.symbol, assetClass: m.metadata?.assetClass ?? null, pref: PREFERRED.indexOf(m.symbol), vol: vol.get(m.symbol) ?? 0 }))
    .sort((x, y) =>
      // a closed equity is usually closed with all its peers: prefer markets with no calendar (crypto) then
      (calendarRefusal ? (y.assetClass === "crypto") - (x.assetClass === "crypto") : 0) ||
      ((y.pref !== -1) - (x.pref !== -1)) || ((x.pref === -1 ? 99 : x.pref) - (y.pref === -1 ? 99 : y.pref)) ||
      (y.vol - x.vol))
    .map((c) => c.symbol);
};

// The whole solver. deps: evalOn(facts, order) -> { violations, a } (pure), factsFor(symbol) -> facts (I/O),
// candidates() -> ranked symbols. Market search is bounded (maxCandidates fetched, maxOptions returned).
export const findFits = async ({ facts, order, violations, evalOn, factsFor, candidates, maxCandidates = 4, maxOptions = 2 }) => {
  const rules = violations.map((x) => x.rule);
  const wait = violations.filter((x) => x.fix === "wait" || x.fix === "none");
  if (wait.length) {
    return {
      kind: "none",
      reason: wait.map((x) => x.detail).join("; "),
      retry: wait.some((x) => x.rule === "dailyOrderCap") ? "after 00:00 UTC (the cap counts placed orders per UTC day)" : wait.some((x) => x.rule === "exchangeNotActive") ? "when Phoenix's runningState is active again" : null,
    };
  }
  if (rules.every((r) => SIZE_FIXABLE.has(r))) {
    const options = sizeFits(order, (o) => evalOn(facts, o), rules);
    if (options.length) return { kind: "size", options, note: "each option was re-checked against every rule on the same live facts" };
    return { kind: "none", reason: `no size of ${order.symbol} at or below this ticket clears every rule` };
  }
  // Market-level refusal (closed, earnings, funding, margin mode, allow-list). The user's bet is THIS market: when the
  // refusal has a time (calendar) or an event (earnings), the first answer is the same ticket on the same market after it.
  // Other markets are a different bet — offered as "different asset, your call", never as the fix.
  const sameBet = sameBetFor(order, violations);
  const calendarRefusal = rules.some((r) => r === "marketClosed" || r === "closeTransitionSoon");
  const all = await candidates({ calendarRefusal });
  const ranked = all.slice(0, maxCandidates);
  const options = [];
  const checked = [];
  for (const symbol of ranked) {
    if (options.length >= maxOptions) break;
    let f;
    try {
      f = await factsFor(symbol);
    } catch (e) {
      checked.push({ symbol, verdict: "unavailable", why: e.message });
      continue;
    }
    const alt = { ...order, symbol: f.symbol };
    const r = evalOn(f, alt);
    const s = summarize(r);
    checked.push({ symbol: f.symbol, ...s });
    if (!r.violations.length) options.push({ strategy: "different asset, same ticket", differentAsset: true, symbol: f.symbol, side: alt.side, notionalUsd: alt.notionalUsd, leverage: alt.leverage, marginUsd: round2(alt.notionalUsd / alt.leverage), check: s, factsFetchedAt: f.fetchedAt });
    else if (r.violations.every((x) => SIZE_FIXABLE.has(x.rule))) {
      const [o] = sizeFits(alt, (x) => evalOn(f, x), r.violations.map((x) => x.rule));
      if (o) options.push({ ...o, strategy: `different asset, ${o.strategy}`, differentAsset: true, factsFetchedAt: f.fetchedAt });
    }
  }
  const scope = `checked ${checked.length} of ${all.length} other active Phoenix markets`;
  const out = options.length
    ? { kind: "markets", options, checked, checkedOf: all.length, note: `Different asset, your call: ${options.length} cleared, ${scope}. A different asset is a different bet; ask the user before switching.` }
    : { kind: "none", reason: `none of the ${checked.length} markets checked (${checked.map((c) => c.symbol).join(", ")}) clears this ticket right now`, checked, checkedOf: all.length };
  return sameBet ? { sameBet, ...out } : out;
};

// The same ticket on the same market, after the thing that blocks it. Reins does not queue orders: the agent re-plans
// then, against fresh Phoenix data, and every rule runs again.
export const sameBetFor = (order, violations) => {
  const t = { symbol: order.symbol, side: order.side, notionalUsd: order.notionalUsd, leverage: order.leverage };
  const cal = violations.find((x) => x.rule === "marketClosed" && x.utcNextTransition);
  if (cal) return { ...t, after: cal.utcNextTransition, when: "calendar", state: cal.nextMarketState ?? null, how: `re-plan this exact ticket after ${cal.utcNextTransition}, when Phoenix's calendar says ${order.symbol} is ${cal.nextMarketState ?? "next"}; Reins does not queue orders` };
  const earn = violations.find((x) => x.rule === "earningsWindow" && x.value);
  if (earn) return { ...t, after: String(earn.value), when: "earnings", state: null, how: `re-plan this exact ticket after ${order.symbol} reports (${earn.value}) and the report leaves your earnings window; Reins does not queue orders` };
  return null;
};
