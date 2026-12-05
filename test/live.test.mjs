// REINS_LIVE=1: the core flow on REAL Phoenix mainnet data (read-only, keyless, no signature).
import { describe, it, expect } from "vitest";
import { createReins } from "../src/plan.mjs";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";
import { createPolicyStore } from "../src/policy.mjs";
import { memoryJournal } from "../src/journal.mjs";
import { PRESETS } from "../src/reins.mjs";

describe.runIf(process.env.REINS_LIVE === "1")("live Phoenix: plan → refuse with fits → re-plan → plan_id → place re-check", () => {
  it("SOL $500 at 10× refuses on the liquidation floor; the fit clears; place stops at would-place", { timeout: 60_000 }, async () => {
    const reins = createReins({ px: createPhoenixRest({ cacheMs: 4000 }), policyStore: createPolicyStore(PRESETS.page), journal: memoryJournal() });
    const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 });
    expect(r.violations.map((v) => v.rule)).toEqual(["minLiqDistancePct"]);
    const o = r.fits.options[0];
    const c = await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage });
    expect(c.verdict).toBe("cleared");
    const p = await reins.place({ plan_id: c.plan_id });
    expect(p.status).toBe("would-place (no funded account)");
    expect(Date.now() - new Date(c.card.fetchedAt).getTime()).toBeLessThan(60_000);
  });
});
