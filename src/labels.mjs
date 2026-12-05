// The stamp text, derived from the verdict's own rule ids — one place for the CLI, the page API and the MCP text card.
const LABEL = {
  marketClosed: "market closed", minLiqDistancePct: "liquidation too close", maxLeverage: "leverage over limit", leverageTier: "over Phoenix leverage tier",
  earningsWindow: "earnings window", fundingAgainst: "funding against you", maxNotionalUsd: "position over cap", allowedMarkets: "market not allowed",
  closeTransitionSoon: "market closes soon", maxSlippageBps: "slippage too high", openInterestCap: "open interest cap", marketNotActive: "market not active",
  exchangeNotActive: "exchange not active", marginMode: "margin mode", belowLotSize: "below lot size", badInput: "bad input", planRate: "plans too fast",
  dailyOrderCap: "daily order cap", policyChanged: "policy changed", planUsed: "plan already used", planExpired: "plan expired", planUnknown: "unknown plan",
};
export const ruleLabel = (rule) => LABEL[rule] ?? String(rule).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
export const stampOf = (r) => {
  if (r.verdict === "cleared" || r.verdict === "placed") return r.verdict === "placed" ? "PLACED" : "CLEARED";
  if (r.verdict === "no_verdict") return "NO VERDICT · PHOENIX UNREACHABLE";
  if (r.refused_by === "reins-unavailable") return "NO VERDICT · PHOENIX UNAVAILABLE"; // Reins never guesses: no data, no verdict
  const v = r.violations ?? [];
  if (!v.length) return "REFUSED";
  return `REFUSED · ${ruleLabel(v[0].rule).toUpperCase()}${v.length > 1 ? ` +${v.length - 1}` : ""}`;
};
