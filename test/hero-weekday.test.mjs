// F5: the hero on a weekday. Judging runs Dec 9 → ~Dec 19, mostly weekdays, when no US equity is closed. The ladder must
// still show a real refusal: rung 2 (an equity whose Phoenix earningsDatesV2 falls inside the window) or rung 3
// (SOL 10×, refused every day by the liquidation floor). Snapshot: the real Friday capture with every calendar
// forced "open" (Phoenix's own answer for 24/5 equities on weekdays), so no market is closed.
import { describe, it, expect } from "vitest";
import { pickRung } from "../src/ladder.mjs";
import { fixtureIndex, fixturePx, capturedAt } from "./helpers/fixtures.mjs";
import { makeReins, PAGE } from "./helpers/reins.mjs";
import { stampOf } from "../src/labels.mjs";
import { listMarkets } from "../src/markets.mjs";

const OPEN = "fri-post-tsla-open";
const allOpen = Object.fromEntries(Object.keys(fixtureIndex(OPEN).files)
  .filter((p) => p.endsWith("/next-market-calendar-transition") && fixtureIndex(OPEN).files[p].status === 200)
  .map((p) => [p, { body: (b) => ({ ...b, currentState: "open" }) }]));
const at = (iso) => () => new Date(iso);

describe("hero on a weekday (no Phoenix market closed)", () => {
  it("the snapshot really has no closed market", async () => {
    const list = await listMarkets(fixturePx(OPEN, { override: allOpen }), { now: () => capturedAt(OPEN) });
    expect(list.markets.filter((m) => m.calendarId && m.calendarState !== "open" && m.calendarState !== "unknown")).toEqual([]);
  });

  it("no earnings inside the window → rung 3: SOL $500 at 10× refused LIQUIDATION TOO CLOSE, a same-market fit clears", async () => {
    const rung = await pickRung(fixturePx(OPEN, { override: allOpen }), PAGE, { now: () => capturedAt(OPEN) });
    expect(rung.rung).toBe(3);
    expect(rung.order).toEqual({ symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 });
    const { reins } = makeReins({ label: OPEN, override: allOpen });
    const r = await reins.plan(rung.order);
    expect(stampOf(r)).toBe(rung.label);
    expect(r.fits.kind).toBe("size");
    expect(r.fits.sameBet).toBeUndefined();
    const o = r.fits.options[0];
    expect(o.symbol).toBe("SOL");
    expect((await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage })).verdict).toBe("cleared");
  });

  it("an equity with Phoenix earnings inside the window → rung 2 (earliest report first), and the market-closed rung's return time is named", async () => {
    const px = fixturePx(OPEN, { override: allOpen });
    const list = await listMarkets(px, { now: () => capturedAt(OPEN) });
    const next = list.markets.filter((m) => m.kind === "equity" && m.earningsNext).map((m) => m.earningsNext.date).sort()[0];
    expect(next).toBeTruthy();
    const dayBefore = new Date(new Date(`${next}T00:00:00Z`).getTime() - 86_400_000).toISOString();
    const rung = await pickRung(px, PAGE, { now: at(dayBefore) });
    expect(rung.rung).toBe(2);
    expect(rung.label).toBe("REFUSED · EARNINGS WINDOW");
    expect(rung.why).toMatch(new RegExp(`reports earnings ${next}`));
  });
});

describe("the dated Saturday replay (public/replay/sat-internal-tsla-closed.json)", () => {
  it("is the same core's output on the 47 captured responses, labelled with the capture time, with no usable plan", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const rp = JSON.parse(readFileSync(join(import.meta.dirname, "..", "public", "replay", "sat-internal-tsla-closed.json"), "utf8"));
    const idx = fixtureIndex("sat-internal-tsla-closed");
    expect(rp).toMatchObject({ replay: true, recordedAt: idx.capturedAt, responses: Object.keys(idx.files).length });
    expect(rp.result.stamp).toBe("REFUSED · MARKET CLOSED");
    expect(rp.result).not.toHaveProperty("plan_id");
    expect(rp.result.fits.sameBet).toMatchObject({ symbol: "TSLA", when: "calendar" });
    const { reins } = makeReins({ label: "sat-internal-tsla-closed" });
    const live = await reins.plan(rp.order);
    expect(live.violations).toEqual(rp.result.violations); // regenerate with scripts/build-replay.mjs if this drifts
  });
});
