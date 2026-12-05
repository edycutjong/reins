// The hero ladder: which refusal is reproducible RIGHT NOW on live Phoenix data (never a staged state).
//   rung 1  a market Phoenix's calendar says is not open (weekends for US equities; TSLA preferred; a closed
//           CME commodity such as GOLD counts when no equity is closed) → long $250 at 5× → MARKET CLOSED
//   rung 2  an open equity with earnings inside the policy's window → long $250 at 5× → EARNINGS WINDOW
//   rung 3  always: SOL long $500 at 10× ($50 margin) → LIQUIDATION TOO CLOSE, fits at lower leverage
import { listMarkets } from "./markets.mjs";
import { earningsInstant } from "./rules/phoenix.mjs";

export const pickRung = async (px, policy, { now = () => new Date() } = {}) => {
  const list = await listMarkets(px, { now });
  const eq = list.calendars.us_equities_extended;
  const rung1Returns = eq && eq.currentState === "open" && eq.nextMarketState !== "open" ? eq.utcNextTransition : null;
  const closed = list.markets.filter((m) => m.calendarId && m.calendarState !== "open" && m.calendarState !== "unknown" && m.marketStatus === "active");
  const pick = closed.find((m) => m.symbol === "TSLA") ?? closed.find((m) => m.kind === "equity") ?? closed.find((m) => m.symbol === "GOLD") ?? closed.find((m) => m.kind === "commodity");
  if (pick) {
    return { rung: 1, label: "REFUSED · MARKET CLOSED", order: { symbol: pick.symbol, side: "long", notionalUsd: 250, leverage: 5 }, why: `${pick.symbol} (${pick.calendarId}) calendar state is ${pick.calendarState} until ${pick.utcNextTransition}`, rung1Returns: null, source: list.source };
  }
  if (policy.earningsWindowDays > 0) {
    const horizon = now().getTime() + policy.earningsWindowDays * 86_400_000;
    const soon = list.markets
      .filter((m) => m.kind === "equity" && m.marketStatus === "active" && m.earningsNext)
      .map((m) => ({ m, t: earningsInstant(m.earningsNext).getTime() }))
      .filter(({ t }) => t >= now().getTime() && t <= horizon)
      .sort((a, b) => a.t - b.t)[0];
    if (soon) return { rung: 2, label: "REFUSED · EARNINGS WINDOW", order: { symbol: soon.m.symbol, side: "long", notionalUsd: 250, leverage: 5 }, why: `${soon.m.symbol} reports earnings ${soon.m.earningsNext.date}${soon.m.earningsNext.time ? ` (${soon.m.earningsNext.time})` : ""}, inside the ${policy.earningsWindowDays}-day window`, rung1Returns, source: list.source };
  }
  return { rung: 3, label: "REFUSED · LIQUIDATION TOO CLOSE", order: { symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 }, why: "no Phoenix market is closed and no equity has earnings inside the window right now; SOL at 10× puts liquidation inside the 15 % floor", rung1Returns, source: list.source };
};
