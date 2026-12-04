import { describe, it, expect } from "vitest";
import { makeReins } from "./helpers/reins.mjs";
import { rankCandidates, sizeFits } from "../src/fits.mjs";
import { parsePolicy } from "../src/policy.mjs";
import { PAGE } from "./helpers/reins.mjs";

const SOL10 = { symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 };

describe("what fits — every refusal's fits re-plans to cleared, or says why none", () => {
  it("acceptance 2: SOL $500 at 10× → only minLiqDistancePct; fits = lower leverage on the same $50 margin; re-plan clears", async () => {
    const { reins } = makeReins();
    const r = await reins.plan(SOL10);
    expect(r.verdict).toBe("refused");
    expect(r.violations.map((v) => v.rule)).toEqual(["minLiqDistancePct"]);
    expect(r.fits.kind).toBe("size");
    const o = r.fits.options[0];
    expect(o).toMatchObject({ strategy: "same margin, lower leverage", marginUsd: 50, symbol: "SOL" });
    expect(o.leverage).toBeLessThan(10);
    expect(o.notionalUsd).toBe(50 * o.leverage);
    const again = await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage });
    expect(again.verdict).toBe("cleared");
  });
  it("a liquidation refusal never offers a lot-rounding artefact (same leverage, tiny size)", async () => {
    const { reins } = makeReins();
    const r = await reins.plan(SOL10);
    expect(r.fits.options.every((o) => o.strategy !== "same leverage, smaller size")).toBe(true);
  });
  it("maxNotionalUsd refusal offers the same leverage at the cap, which re-plans to cleared", async () => {
    const { reins } = makeReins({ policy: { maxNotionalUsd: 100 } });
    const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 });
    expect(r.violations.map((v) => v.rule)).toEqual(["maxNotionalUsd"]);
    const b = r.fits.options.find((o) => o.strategy === "same leverage, smaller size");
    expect(b).toMatchObject({ notionalUsd: 100, leverage: 5 });
    expect((await reins.plan({ symbol: "SOL", side: "long", notionalUsd: b.notionalUsd, leverage: b.leverage })).verdict).toBe("cleared");
  });
  it("closed market (GOLD, captured afterHours) → fits names other markets that clear the SAME ticket, SOL first; each re-plans to cleared", async () => {
    const { reins } = makeReins();
    const r = await reins.plan({ symbol: "GOLD", side: "long", notionalUsd: 250, leverage: 5 });
    expect(r.violations.map((v) => v.rule)).toEqual(["marketClosed"]);
    expect(r.fits.kind).toBe("markets");
    expect(r.fits.options[0]).toMatchObject({ symbol: "SOL", notionalUsd: 250, leverage: 5, check: { verdict: "cleared" } });
    expect(r.fits.sameMarketAt).toMatchObject({ symbol: "GOLD", state: "open" });
    for (const o of r.fits.options) expect((await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage })).verdict).toBe("cleared");
  });
  it("daily cap → fits none with the retry time", async () => {
    const { reins, journal } = makeReins({ policy: { dailyOrderCap: 0 } });
    const r = await reins.plan({ symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 });
    expect(r.violations.map((v) => v.rule)).toEqual(["dailyOrderCap"]);
    expect(r.fits).toMatchObject({ kind: "none", retry: expect.stringMatching(/UTC/) });
    expect(journal.read().at(-1).kind).toBe("refusal");
  });
  it("rankCandidates: allowed + active only, SOL/BTC/ETH first, crypto first on a calendar refusal", () => {
    const markets = [{ symbol: "AAPL", marketStatus: "active", metadata: { assetClass: "equities" } }, { symbol: "ETH", marketStatus: "active", metadata: { assetClass: "crypto" } }, { symbol: "SOL", marketStatus: "active", metadata: { assetClass: "crypto" } }, { symbol: "DOGE", marketStatus: "closeOnly", metadata: { assetClass: "crypto" } }];
    const p = parsePolicy(JSON.stringify(PAGE));
    expect(rankCandidates({ markets, policy: p, exclude: "TSLA", calendarRefusal: true })).toEqual(["SOL", "ETH", "AAPL"]);
    expect(rankCandidates({ markets, policy: parsePolicy(JSON.stringify({ ...PAGE, allowedMarkets: ["AAPL", "ETH"] })), exclude: "TSLA" })).toEqual(["ETH", "AAPL"]);
  });
  it("sizeFits returns nothing when even the smallest order fails", () => {
    expect(sizeFits({ symbol: "X", side: "long", notionalUsd: 100, leverage: 5 }, () => ({ violations: [{ rule: "minLiqDistancePct" }] }), ["minLiqDistancePct"])).toEqual([]);
  });
});
