// Live Phoenix data -> one immutable facts snapshot per market. Every fact carries the endpoint it came from
// and when it was fetched (sources[]), so a refusal can cite "Phoenix field X at time T", never a guess.
// assess(facts, order) adds the order-dependent numbers (size in lots, Phoenix's leverage tier for that size,
// slippage walked through the live book, liquidation from Phoenix's own margin engine on a hypothetical account).
import { hypotheticalLiquidation } from "./margin.mjs";

export class ReinsUnavailable extends Error {
  constructor(endpoint, status, detail) {
    super(`Phoenix ${endpoint} did not answer usefully (${status ?? "network error"}): ${detail}`);
    Object.assign(this, { name: "ReinsUnavailable", endpoint, status: status ?? null, detail });
  }
}
export class UnknownMarket extends Error {
  constructor(symbol) {
    super(`Phoenix has no perp market named ${symbol}`);
    Object.assign(this, { name: "UnknownMarket", symbol });
  }
}

const KIND = { crypto: "crypto", equities: "equity", commodities: "commodity" };
// Phoenix leaves assetClass empty on three markets (USDJPY, GBPUSD, EURUSD): say "unclassified", never guess.
export const kindOf = (m) => KIND[m?.metadata?.assetClass] ?? (m?.metadata?.assetClass == null ? "unclassified" : String(m.metadata.assetClass));

// Phoenix calendars are written in US Eastern time (docs: equities price externally "Sun 8 PM → Fri 8 PM ET").
const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const etParts = (d) => Object.fromEntries(ET.formatToParts(d).map((p) => [p.type, p.value]));

// The calendar session in force at `at` (mode e.g. CASH_SESSION, OVERNIGHT, INTERNAL), from the calendar JSON.
// The market-calendar endpoint returns the calendar twice, in two shapes: `calendar` (weeklySchedule.{Day}.sessions
// [{start,end,mode}]) and `rawJson` (a string: weekly_schedule.{Day}.{MODE:[{start,end}]}). Both are accepted.
export const sessionAt = (calendar, at) => {
  if (!calendar) return null;
  const p = etParts(at);
  const day = p.weekday;
  const date = `${p.year}-${p.month}-${p.day}`;
  const hms = `${p.hour}:${p.minute}:${p.second}`;
  const norm = (d) => {
    if (!d) return null;
    if (Array.isArray(d.sessions)) return d.sessions;
    return Object.entries(d).flatMap(([mode, list]) => (Array.isArray(list) ? list.map((s) => ({ ...s, mode })) : []));
  };
  const overrides = calendar.dateOverrides ?? calendar.date_overrides ?? {};
  const weekly = calendar.weeklySchedule ?? calendar.weekly_schedule ?? {};
  const sessions = norm(overrides[date]) ?? norm(weekly[day]) ?? [];
  const hit = sessions.find((s) => s.start <= hms && (s.end === "00:00:00" || hms < s.end));
  return { mode: hit?.mode ?? "NONE", etDate: date, etWeekday: day, etTime: hms.slice(0, 5), override: Boolean(overrides[date]) };
};

// lite: for "what fits" candidates — market params come from the (cached) markets list and the mark from the
// (cached) stats feed, both cited as such, so checking an alternative market costs 3 new Phoenix calls, not 6.
export const gatherFacts = async (px, symbol, { fresh = false, now = () => new Date(), withSession = true, lite = false } = {}) => {
  const sym = String(symbol).toUpperCase();
  const o = { fresh };
  const sources = [];
  const cite = (r, fields) => {
    sources.push({ endpoint: r.path ?? new URL(r.url).pathname, status: r.status, fetchedAt: r.fetchedAt, ms: r.ms, fields });
    return r.body;
  };
  const need = async (endpoint, p) => {
    try {
      return await p;
    } catch (e) {
      if (e?.status === 404 && endpoint.includes("/view/exchange/market/")) throw new UnknownMarket(sym);
      throw new ReinsUnavailable(endpoint, e?.status, e?.body?.message ?? e?.message ?? String(e));
    }
  };

  const status = cite(await need("/v1/view/exchange/status", px.exchangeStatus(o)), ["runningState", "active", "gated"]);
  const MARKET_FIELDS = ["marketStatus", "leverageTiers", "isolatedOnly", "takerFee", "riskFactors", "openInterestCapBaseLots", "statsSnapshot.openInterestBaseLots", "metadata.earningsDatesV2", "metadata.assetClass"];
  let m;
  if (lite) {
    const list = await need("/v1/view/exchange/markets", px.markets(o));
    const entry = (list.body ?? []).find((x) => x.symbol === sym);
    if (!entry) throw new UnknownMarket(sym);
    m = cite({ ...list, body: entry }, MARKET_FIELDS.map((f) => `[${sym}].${f}`));
  } else m = cite(await need(`/v1/view/exchange/market/${sym}`, px.market(sym, o)), MARKET_FIELDS);

  // Calendar: Phoenix answers 404 market_calendar_not_configured for 24/7 markets (crypto, FX). That is a fact.
  let calendar;
  try {
    const t = cite(await px.nextCalendarTransition(sym, o), ["currentState", "nextMarketState", "utcNextTransition"]);
    calendar = { configured: true, calendarId: t.marketCalendarId, currentState: t.currentState, nextMarketState: t.nextMarketState, utcNextTransition: t.utcNextTransition };
  } catch (e) {
    if (e?.status === 404 && e?.body?.error === "market_calendar_not_configured") {
      sources.push({ endpoint: `/v1/market/${sym}/next-market-calendar-transition`, status: 404, fetchedAt: e.meta?.fetchedAt ?? now().toISOString(), ms: e.meta?.ms, fields: ["error=market_calendar_not_configured"] });
      calendar = { configured: false, currentState: "open", note: "Phoenix has no market calendar for this market (it trades 24/7)" };
    } else throw new ReinsUnavailable(`/v1/market/${sym}/next-market-calendar-transition`, e?.status, e?.body?.message ?? e?.message);
  }
  // Only when the market is not open: read the calendar JSON to name the session (e.g. INTERNAL = Phoenix
  // prices it internally while the external market is shut). Informative; the rule reads currentState.
  if (withSession && calendar.configured && calendar.currentState !== "open") {
    try {
      const c = cite(await px.marketCalendar(sym, o), ["calendar.weeklySchedule", "calendar.dateOverrides"]);
      calendar.session = sessionAt(c.calendar, now());
    } catch { calendar.session = null; }
  }

  const fr = cite(await need(`/v1/funding/${sym}/rates`, px.fundingRates(sym, o)), ["rates[-1].fundingRatePercentage"]);
  const rates = [...(fr.rates ?? [])].sort((a, b) => a.timestamp - b.timestamp);
  const latest = rates.at(-1);
  const intervalSeconds = m.fundingIntervalSeconds; // no silent default: a missing interval → fundingUnknown
  const ratePct = latest ? Number(latest.fundingRatePercentage) : null;
  const funding = latest && Number.isFinite(ratePct) && intervalSeconds > 0
    ? { ratePctPerInterval: ratePct, intervalSeconds, at: new Date(latest.timestamp * 1000).toISOString(), annualisedPct: ratePct * ((365 * 24 * 3600) / intervalSeconds), payer: ratePct > 0 ? "longs pay shorts" : ratePct < 0 ? "shorts pay longs" : "none" }
    : null;

  const ob = cite(await need(`/v1/view/orderbook/${sym}`, px.orderbook(sym, o)), ["bids", "asks", "mid", "slot"]);
  let mk = null;
  if (lite) {
    const st = await px.statsLatest(o).catch(() => null);
    const row = st?.body?.markets?.find((x) => x.symbol === sym);
    if (row?.mark_price > 0) mk = cite({ ...st, body: { markPrice: { price: row.mark_price, slot: null } } }, [`[${sym}].mark_price`]);
  }
  mk ??= cite(await need(`/v1/market/${sym}/mark-price`, px.markPrice(sym, o)), ["markPrice.price", "markPrice.slot"]);
  const markPriceUsd = Number(mk.markPrice?.price);
  if (!(markPriceUsd > 0)) throw new ReinsUnavailable(`/v1/market/${sym}/mark-price`, 200, "no usable mark price");

  const tiers = [...(m.leverageTiers ?? [])].map((t) => ({ maxLeverage: Number(t.maxLeverage), maxSizeBaseLots: Number(t.maxSizeBaseLots) })).sort((a, b) => a.maxSizeBaseLots - b.maxSizeBaseLots);
  // A garbled number must never reach a comparison (NaN > limit is false = a silent pass): refuse with no verdict.
  if (tiers.some((t) => !(t.maxLeverage > 0) || !(t.maxSizeBaseLots > 0))) throw new ReinsUnavailable(`/v1/view/exchange/market/${sym}`, 200, "unreadable leverageTiers (non-numeric or non-positive bound)");
  const lvl = (rows, side) => (rows ?? []).map((r) => {
    const p = Number(r?.[0]), q = Number(r?.[1]);
    if (!(p > 0) || !(q >= 0)) throw new ReinsUnavailable(`/v1/view/orderbook/${sym}`, 200, `unreadable ${side} level ${String(JSON.stringify(r)).slice(0, 40)}`);
    return [p, q];
  });
  const finiteOrNull = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Number(x));
  const fetchedAt = sources.map((s) => s.fetchedAt).sort()[0];
  const { description, logoUri, ...meta } = m.metadata ?? {};
  return Object.freeze({
    symbol: m.symbol,
    kind: kindOf(m),
    exchange: { runningState: status.runningState, active: status.active, gated: status.gated },
    marketStatus: m.marketStatus,
    isolatedOnly: Boolean(m.isolatedOnly),
    leverageTiers: tiers,
    maxLeverage: tiers[0]?.maxLeverage ?? 0,
    baseLotsDecimals: m.baseLotsDecimals,
    takerFee: m.takerFee ?? null,
    openInterestCapBaseLots: finiteOrNull(m.openInterestCapBaseLots), // null (missing or non-numeric) → openInterestUnknown
    openInterestBaseLots: finiteOrNull(m.statsSnapshot?.openInterestBaseLots),
    earningsDates: (meta.earningsDatesV2 ?? []).map((e) => ({ date: e.date, time: e.time ?? null })),
    calendar,
    funding,
    book: { bids: lvl(ob.bids, "bid"), asks: lvl(ob.asks, "ask"), mid: ob.mid, slot: ob.slot },
    markPriceUsd,
    markSlot: mk.markPrice?.slot ?? mk.slot,
    fetchedAt,
    sources,
    // The REST market body, for Phoenix's margin engine (Rise createMarginCalculator) in assess().
    restMarket: { ...m, metadata: meta },
  });
};

// Walk the visible book for `sizeUnits` on the taking side. Returns average fill vs mid in bps, or null when
// the visible book is too thin to fill the size (the slippage rule then refuses: Reins never guesses depth).
export const walkBook = (book, side, sizeUnits) => {
  const levels = side === "long" ? book.asks : book.bids;
  let left = sizeUnits;
  let cost = 0;
  for (const [price, size] of levels) {
    const take = Math.min(left, Number(size));
    cost += take * Number(price);
    left -= take;
    if (left <= 1e-12) break;
  }
  const mid = Number(book.mid ?? (Number(book.bids[0]?.[0]) + Number(book.asks[0]?.[0])) / 2);
  if (left > 1e-12 || !(mid > 0) || !Number.isFinite(cost)) return { filled: false, levels: levels.length, avgPrice: null, slippageBps: null };
  const avg = cost / sizeUnits;
  return { filled: true, levels: levels.length, avgPrice: avg, slippageBps: (Math.abs(avg - mid) / mid) * 1e4 };
};

// The tier Phoenix applies to a position of `sizeBaseLots`: the first tier whose size bound covers it.
export const tierFor = (tiers, sizeBaseLots) => {
  const i = tiers.findIndex((t) => sizeBaseLots <= t.maxSizeBaseLots);
  return i === -1 ? { index: -1, maxLeverage: 0, maxSizeBaseLots: tiers.at(-1)?.maxSizeBaseLots ?? 0 } : { index: i, ...tiers[i] };
};

// Order-dependent numbers. order = { symbol, side: long|short, notionalUsd, leverage }. Pure given facts.
// existingPositionUsd = exposure ALREADY open in the order's direction (USD, ≥ 0; isolated subaccounts do not net):
// the position cap and Phoenix's leverage tier apply to the exposure the order leaves, not to the order alone
// (Tier B reads it from Phoenix; Tier A has no account → 0).
export const assess = (facts, order, { existingPositionUsd = 0, liquidation = tierALiquidation } = {}) => {
  const marginUsd = order.notionalUsd / order.leverage;
  const sizeUnits = order.notionalUsd / facts.markPriceUsd;
  const sizeBaseLots = Math.floor(sizeUnits * 10 ** facts.baseLotsDecimals);
  const positionAfterUsd = Math.max(0, existingPositionUsd) + order.notionalUsd;
  const positionAfterLots = Math.floor((positionAfterUsd / facts.markPriceUsd) * 10 ** facts.baseLotsDecimals);
  const tier = tierFor(facts.leverageTiers, positionAfterLots);
  const book = walkBook(facts.book, order.side, sizeUnits);
  let liq;
  try {
    liq = sizeBaseLots > 0 ? liquidation(facts, order, marginUsd) : { priceUsd: null, distancePct: null, source: "none (size below one lot)" };
  } catch (e) {
    liq = { priceUsd: null, distancePct: null, source: "error", error: e.message };
  }
  return {
    marginUsd, sizeUnits, sizeBaseLots,
    existingPositionUsd, positionAfterUsd, positionAfterLots,
    tier,
    slippage: book,
    feeUsd: facts.takerFee == null ? null : order.notionalUsd * facts.takerFee,
    liq,
  };
};

// Tier A: Phoenix's own margin engine (Rise SDK) on a HYPOTHETICAL isolated account holding exactly the order's margin.
export const TIER_A_LIQ_SOURCE = "estimate, computed locally with Phoenix's Rise SDK margin calculator (createMarginCalculator) on a hypothetical isolated account";
export const tierALiquidation = (facts, order, marginUsd) => {
  const r = hypotheticalLiquidation({ market: facts.restMarket, markPriceUsd: facts.markPriceUsd, side: order.side === "long" ? "bid" : "ask", notionalUsd: order.notionalUsd, collateralUsd: marginUsd });
  return { priceUsd: r.liquidationPriceUsd, distancePct: r.liquidationDistancePct, source: TIER_A_LIQ_SOURCE, hypothetical: true, ...(r.liquidationPriceUsd == null ? { note: "the margin engine returns no liquidation price for this position (margin covers it)" } : {}) };
};

// JSON view of facts for a card / tool result (drops the raw REST market body).
export const publicFacts = (f) => {
  const { restMarket, book, ...rest } = f;
  return { ...rest, book: { mid: book.mid, slot: book.slot, bestBid: book.bids[0] ?? null, bestAsk: book.asks[0] ?? null, levels: { bids: book.bids.length, asks: book.asks.length } } };
};
