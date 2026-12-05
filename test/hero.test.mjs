// The hero flow on REAL captured Phoenix responses (no derived fields): an agent asks for TSLA while Phoenix's
// calendar says TSLA is closed (Saturday, INTERNAL pricing). Reins refuses, citing Phoenix's calendar fields, says
// what fits, and the agent's re-plan with that option gets a single-use plan_id; placing it stops at Tier A's
// "would-place (no funded account)". Runs once the fixture set has been captured while TSLA was closed.
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeReins } from "./helpers/reins.mjs";
import { fixtureBody, capturedAt } from "./helpers/fixtures.mjs";

const CLOSED = "sat-internal-tsla-closed";
const have = existsSync(join(import.meta.dirname, "fixtures", "phoenix", CLOSED, "index.json"));
const TSLA = { symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 };

describe.skipIf(!have)(`hero: TSLA while Phoenix says closed (${CLOSED})`, () => {
  it("refuses marketClosed with Phoenix's own calendar fields, then a fits re-plan clears with a plan_id", async () => {
    const t = fixtureBody(CLOSED, "/v1/market/TSLA/next-market-calendar-transition");
    expect(t.currentState).not.toBe("open"); // the capture really is a closed TSLA (Phoenix's word, not ours)

    const { reins, journal } = makeReins({ label: CLOSED });
    const r = await reins.plan(TSLA, { client: "hero-test" });
    expect(r).toMatchObject({ verdict: "refused", refused_by: "policy" });
    expect(r.violations.map((v) => v.rule)).toEqual(["marketClosed"]);
    expect(r.violations[0]).toMatchObject({
      field: "currentState", source: "/v1/market/TSLA/next-market-calendar-transition",
      value: t.currentState, limit: "open", utcNextTransition: t.utcNextTransition, nextMarketState: t.nextMarketState,
    });
    expect(new Date(r.violations[0].utcNextTransition).getTime()).toBeGreaterThan(capturedAt(CLOSED).getTime());

    // what fits: the same ticket on another market that is open, every rule re-run on its live facts
    expect(r.fits.kind).toBe("markets");
    const o = r.fits.options[0];
    expect(o).toMatchObject({ side: "long", notionalUsd: 250, leverage: 5, check: { verdict: "cleared" } });
    expect(o.symbol).not.toBe("TSLA");
    expect(o.differentAsset).toBe(true);
    // ...but the first answer is the user's own bet: TSLA, same ticket, at Phoenix's next transition
    expect(r.fits.sameBet).toMatchObject({ symbol: "TSLA", notionalUsd: 250, leverage: 5, when: "calendar", after: t.utcNextTransition });

    const re = await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage }, { client: "hero-test" });
    expect(re.verdict).toBe("cleared");
    expect(re.plan_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(re.card.liquidation.distancePct).toBeGreaterThanOrEqual(15);

    const placed = await reins.place({ plan_id: re.plan_id }, { client: "hero-test" });
    expect(placed).toMatchObject({ verdict: "cleared", status: "would-place (no funded account)", tier: "A", recheck: "passed" });

    // the journal tells the whole story in order: refusal (TSLA) → plan (fits) → place (would-place, not a send)
    const rows = journal.read();
    expect(rows.map((x) => [x.kind, x.symbol])).toEqual([["refusal", "TSLA"], ["plan", o.symbol], ["place", o.symbol]]);
    expect(rows[2]).toMatchObject({ sent: false });
    expect(journal.ordersToday()).toBe(0);
  });
});
