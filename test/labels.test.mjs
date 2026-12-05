import { describe, it, expect } from "vitest";
import { stampOf, ruleLabel } from "../src/labels.mjs";

describe("stamp text comes from the verdict", () => {
  it("names the first violated rule and counts the rest", () => {
    expect(stampOf({ verdict: "refused", violations: [{ rule: "marketClosed" }] })).toBe("REFUSED · MARKET CLOSED");
    expect(stampOf({ verdict: "refused", violations: [{ rule: "minLiqDistancePct" }, { rule: "maxLeverage" }] })).toBe("REFUSED · LIQUIDATION TOO CLOSE +1");
  });
  it("cleared, placed and no-verdict are not 'refused'", () => {
    expect(stampOf({ verdict: "cleared" })).toBe("CLEARED");
    expect(stampOf({ verdict: "no_verdict" })).toBe("NO VERDICT · PHOENIX UNREACHABLE");
  });
  it("no Phoenix data is a no-verdict, never a refusal", () => expect(stampOf({ verdict: "refused", refused_by: "reins-unavailable", violations: [{ rule: "phoenixUnavailable" }] })).toBe("NO VERDICT · PHOENIX UNAVAILABLE"));
  it("an unknown rule id is still readable", () => expect(ruleLabel("someNewRule")).toBe("some new rule"));
});
