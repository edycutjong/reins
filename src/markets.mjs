// Every Phoenix market in one view: kind, calendar state, first-tier max leverage, funding, mark, 24 h volume.
// Calendar state comes from ONE next-market-calendar-transition call per distinct calendar id: each market's
// own `metadata.calendar.id` (Phoenix's mapping) says which calendar it runs on; markets with no calendar trade
// 24/7. That keeps the whole list inside Phoenix's rate limit (~3 req/s) instead of 115 calendar calls.
import { kindOf } from "./phoenix/facts.mjs";

export const listMarkets = async (px, { symbol, closed = false, now = () => new Date() } = {}) => {
  const [m, s] = await Promise.all([px.markets(), px.statsLatest().catch((e) => ({ body: null, error: e }))]);
  const stats = new Map((s.body?.markets ?? []).map((x) => [x.symbol, x]));
  const calIds = [...new Set(m.body.map((x) => x.metadata?.calendar?.id).filter(Boolean))];
  const transitions = {};
  await Promise.all(calIds.map(async (id) => {
    const on = m.body.filter((x) => x.metadata?.calendar?.id === id);
    const sample = on.find((x) => x.symbol === "TSLA" || x.symbol === "GOLD") ?? on[0];
    try {
      const t = await px.nextCalendarTransition(sample.symbol);
      transitions[id] = { ...t.body, sampleSymbol: sample.symbol, fetchedAt: t.fetchedAt };
    } catch (e) {
      transitions[id] = { error: e.message, sampleSymbol: sample.symbol };
    }
  }));
  let rows = m.body.map((x) => {
    const calId = x.metadata?.calendar?.id ?? null;
    const t = calId ? transitions[calId] : null;
    const st = stats.get(x.symbol);
    const tiers = [...(x.leverageTiers ?? [])].sort((a, b) => a.maxSizeBaseLots - b.maxSizeBaseLots);
    return {
      symbol: x.symbol,
      kind: kindOf(x),
      marketStatus: x.marketStatus,
      calendarId: calId,
      calendarState: calId ? (t?.currentState ?? "unknown") : "open (no calendar: 24/7)",
      utcNextTransition: t?.utcNextTransition ?? null,
      nextMarketState: t?.nextMarketState ?? null,
      maxLeverage: tiers[0]?.maxLeverage ?? null,
      isolatedOnly: Boolean(x.isolatedOnly),
      takerFee: x.takerFee,
      markPriceUsd: st?.mark_price ?? null,
      dayVolumeUsd: st?.day_volume_usd ?? null,
      earningsNext: (x.metadata?.earningsDatesV2 ?? []).filter((e) => e.date >= now().toISOString().slice(0, 10)).sort((a, b) => (a.date < b.date ? -1 : 1))[0] ?? null,
    };
  });
  if (symbol) rows = rows.filter((r) => r.symbol === String(symbol).toUpperCase());
  // "unknown" (the calendar read failed) is never reported as closed: Reins does not guess a market state.
  if (closed) rows = rows.filter((r) => r.calendarId && r.calendarState !== "open" && r.calendarState !== "unknown");
  return {
    count: rows.length,
    markets: rows,
    calendars: transitions,
    source: { endpoints: ["/v1/view/exchange/markets", "/v1/markets/stats/latest", ...calIds.map((id) => `/v1/market/${transitions[id].sampleSymbol}/next-market-calendar-transition (calendar ${id})`)], fetchedAt: m.fetchedAt },
  };
};
