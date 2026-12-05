// Regression tests for the P1b loop-QA round-1 findings (each names the finding it pins).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReins } from "./helpers/reins.mjs";
import { factsOf, pagePolicy, OPEN } from "./helpers/facts.mjs";
import { assess } from "../src/phoenix/facts.mjs";
import { evaluate } from "../src/rules/phoenix.mjs";
import { positionUsdFromState } from "../src/phoenix/position.mjs";
import { memoryJournal, createJournal } from "../src/journal.mjs";
import { renderDemo } from "../src/demo.mjs";
import { capturedAt } from "./helpers/fixtures.mjs";
import { fixtureServer } from "./helpers/server.mjs";

const SOL5 = { symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 };
const TB = () => ({ enabled: true, tier: "B", maxUsd: 40 });
const exWith = (enh, send = async () => ({ signature: "5".repeat(87), slot: 1, txStatus: "confirmed", err: null })) => async () => ({ build: async ({ a }) => ({ request: {}, instructions: [], estimatedLiquidationPriceUsd: typeof enh === "function" ? enh(a) : enh }), send });

describe("H1 position cap uses the real open position (Tier B)", () => {
  it("trader state → gross exposure per direction (isolated subaccounts do not net)", async () => {
    const f = await factsOf("SOL");
    const body = { snapshot: { subaccounts: [{ positions: [{ symbol: "SOL", basePositionLots: "100" }, { symbol: "BTC", basePositionLots: "5" }] }, { positions: [{ symbol: "SOL", basePositionLots: "-40" }] }] } };
    const e = positionUsdFromState(body, "SOL", f);
    expect(e.longUsd).toBeCloseTo(1 * f.markPriceUsd, 9);
    expect(e.shortUsd).toBeCloseTo(0.4 * f.markPriceUsd, 9);
    expect(() => positionUsdFromState({}, "SOL", f)).toThrow(/subaccounts/);
  });
  it("$30 long open + $30 long order breaches a $40 cap; the fit accounts for it and re-plans to cleared", async () => {
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, existingPositionUsd: async () => ({ longUsd: 30, shortUsd: 0 }) });
    const r = await reins.plan(SOL5);
    expect(r.violations.map((v) => v.rule)).toEqual(["maxNotionalUsd"]);
    expect(r.violations[0].detail).toMatch(/\$30 long already open/);
    const o = r.fits.options.find((x) => x.strategy === "same leverage, smaller size");
    expect(o.notionalUsd).toBeLessThanOrEqual(10);
    expect((await reins.plan({ ...SOL5, notionalUsd: o.notionalUsd })).verdict).toBe("cleared");
  });
  it("an opposite position (another isolated subaccount) neither adds to nor shrinks the cap", async () => {
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, existingPositionUsd: async () => ({ longUsd: 0, shortUsd: 30 }) });
    expect((await reins.plan(SOL5)).verdict).toBe("cleared");
    expect((await reins.plan({ ...SOL5, notionalUsd: 45, leverage: 5 })).violations.map((v) => v.rule)).toEqual(["maxNotionalUsd"]);
  });
  it("what-fits candidates are judged on THEIR open exposure, not the refused market's", async () => {
    const byMarket = { GOLD: 0, SOL: 990, BTC: 0 };
    const { reins } = makeReins({ existingPositionUsd: async (s) => ({ longUsd: byMarket[s] ?? 0, shortUsd: 0 }) });
    const r = await reins.plan({ symbol: "GOLD", side: "long", notionalUsd: 250, leverage: 5 });
    expect(r.violations.map((v) => v.rule)).toEqual(["marketClosed"]);
    // SOL holds $990 of a $1000 cap: it may only appear resized to ≤ $10, never at the same $250 ticket
    for (const o of r.fits.options.filter((x) => x.symbol === "SOL")) expect(o.notionalUsd).toBeLessThanOrEqual(10);
    expect(r.fits.options.some((o) => o.symbol === "BTC" && o.notionalUsd === 250)).toBe(true);
    for (const o of r.fits.options) expect((await reins.plan({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage })).verdict).toBe("cleared");
  });
  it("an unreadable account refuses (reins-unavailable), never treated as flat", async () => {
    const { ReinsUnavailable } = await import("../src/phoenix/facts.mjs");
    const { reins } = makeReins({ existingPositionUsd: async () => { throw new ReinsUnavailable("/v1/trader/state/X", 500, "down"); } });
    expect((await reins.plan(SOL5)).refused_by).toBe("reins-unavailable");
  });
});

describe("H2 + M6 Tier B send guards", () => {
  it("Phoenix's builder gives no liquidation estimate → liqSourcesUnavailable, nothing sent", async () => {
    let sent = false;
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exWith(null, async () => { sent = true; }) });
    const r = await reins.place({ plan_id: (await reins.plan(SOL5)).plan_id });
    expect(r.violations[0].rule).toBe("liqSourcesUnavailable");
    expect(sent).toBe(false);
  });
  it("shorts are refused on mainnet (no sell-side price bound) with fits none", async () => {
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exWith((a) => a.liq.priceUsd) });
    const r = await reins.plan({ ...SOL5, side: "short" });
    expect(r.violations.map((v) => v.rule)).toContain("tierBShortUnbounded");
    expect(r.fits.kind).toBe("none");
  });
  it("a broken key file is journaled as a refusal, not an uncaught throw", async () => {
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: async () => { throw new Error("bad key file"); } });
    const r = await reins.place({ plan_id: (await reins.plan(SOL5)).plan_id });
    expect(r).toMatchObject({ verdict: "refused", refused_by: "reins", violations: [{ rule: "signerUnavailable" }] }); // round 3: local cause, not the exchange
  });
});

describe("round 2: estimate sanity, program allowlist, serialized place", () => {
  it("a non-numeric or wrong-side builder estimate refuses liqSourcesUnavailable", async () => {
    for (const enh of ["n/a", NaN, (a) => a.liq.priceUsd * 3]) {
      let sent = false;
      const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exWith(enh, async () => { sent = true; }) });
      const r = await reins.place({ plan_id: (await reins.plan(SOL5)).plan_id });
      expect(r.violations[0].rule).toBe("liqSourcesUnavailable");
      expect(sent).toBe(false);
    }
  });
  it("two places racing with a daily cap of 1: exactly one sends", async () => {
    let sends = 0;
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40, dailyOrderCap: 1 }, tierB: TB, executor: exWith((a) => a.liq.priceUsd, async () => { sends++; return { signature: "5".repeat(87), slot: 1, txStatus: "confirmed", err: null }; }) });
    const [p1, p2] = [await reins.plan(SOL5), await reins.plan(SOL5)];
    const rs = await Promise.all([reins.place({ plan_id: p1.plan_id }), reins.place({ plan_id: p2.plan_id })]);
    expect(sends).toBe(1);
    expect(rs.map((r) => r.verdict).sort()).toEqual(["placed", "refused"]);
    expect(rs.find((r) => r.verdict === "refused").violations.map((v) => v.rule)).toContain("dailyOrderCap");
  });
  it("a receipt that cannot be journaled still returns the signature", async () => {
    const { reins, journal } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: TB, executor: exWith((a) => a.liq.priceUsd) });
    const p = await reins.plan(SOL5);
    const orig = journal.append;
    journal.append = (e) => { if (e.kind === "receipt") throw new Error("disk full"); return orig(e); };
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r).toMatchObject({ verdict: "placed", signature: "5".repeat(87), journalRow: null });
  });
});

describe("M1 liquidation never silently missing", () => {
  it("no liquidation price at > 1× refuses liquidationUnknown; at 1× passes with an explicit note", async () => {
    const f = await factsOf("SOL");
    const run = (o, liq) => { const a = assess(f, o, { liquidation: () => liq }); return evaluate({ facts: f, order: o, a, policy: pagePolicy(), now: capturedAt(OPEN), ordersToday: 0 }).map((v) => v.rule); };
    expect(run({ symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 }, { priceUsd: null, distancePct: null, source: "engine" })).toEqual(["liquidationUnknown"]);
    expect(run({ symbol: "SOL", side: "long", notionalUsd: 30, leverage: 1 }, { priceUsd: null, distancePct: null, source: "engine" })).toEqual([]);
    const a1 = assess(f, { symbol: "SOL", side: "long", notionalUsd: 30, leverage: 1 });
    if (a1.liq.priceUsd == null) expect(a1.liq.note).toMatch(/no liquidation price/);
  });
});

describe("M2 place-time refusal carries fits", () => {
  it("market closes between plan and place → refusal with markets that clear now", async () => {
    const state = { s: "open" };
    const { reins } = makeReins({ override: { "/v1/market/TSLA/next-market-calendar-transition": { body: (b) => ({ ...b, currentState: state.s }) } } });
    const p = await reins.plan({ symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 });
    state.s = "afterHours";
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r.fits.kind).toBe("markets");
    expect(r.fits.options[0].check.verdict).toBe("cleared");
  });
});

describe("M8 fail closed on missing Phoenix data", () => {
  it("no OI cap → openInterestUnknown; open market without a transition time → calendarUnknown; no fee → null, not $0", async () => {
    const SOL = await factsOf("SOL");
    const TSLA = await factsOf("TSLA");
    const o = { symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5 };
    const ev = (f, ord = o) => evaluate({ facts: f, order: ord, a: assess(f, ord), policy: pagePolicy(), now: capturedAt(OPEN), ordersToday: 0 }).map((v) => v.rule);
    expect(ev({ ...SOL, openInterestCapBaseLots: null })).toContain("openInterestUnknown");
    expect(ev({ ...TSLA, calendar: { ...TSLA.calendar, utcNextTransition: null } }, { ...o, symbol: "TSLA" })).toContain("calendarUnknown");
    expect(assess({ ...SOL, takerFee: null }, o).feeUsd).toBeNull();
    expect(ev({ ...SOL, openInterestBaseLots: null })).toContain("openInterestUnknown");
    expect(ev({ ...SOL, funding: null })).toContain("fundingUnknown");
    const past = new Date(new Date(capturedAt(OPEN)).getTime() - 3600_000).toISOString();
    expect(ev({ ...TSLA, calendar: { ...TSLA.calendar, utcNextTransition: past } }, { ...o, symbol: "TSLA" })).toContain("calendarUnknown");
    expect(ev({ ...TSLA, earningsDates: [{ date: "TBD", time: null }] }, { ...o, symbol: "TSLA" })).toContain("earningsUnknown");
  });
});

describe("M5 + lows: receipts, journal numbering, CLI", () => {
  it("an unconfirmed receipt is shown without a Solscan link", () => {
    const j = memoryJournal();
    j.append({ kind: "receipt", symbol: "SOL", signature: "6".repeat(87), txStatus: "unconfirmed", tier: "B" });
    const md = renderDemo(j.read());
    expect(md).not.toMatch(/solscan/);
    expect(md).toMatch(/not confirmed/);
  });
  it("two writers on one journal never reuse a row number", () => {
    const p = join(mkdtempSync(join(tmpdir(), "reins-j-")), "j.jsonl");
    const a = createJournal(p), b = createJournal(p);
    a.append({ kind: "plan" }); b.append({ kind: "plan" }); a.append({ kind: "plan" });
    expect(a.read().map((r) => r.n)).toEqual([1, 2, 3]);
  });
  let srv;
  beforeAll(async () => { srv = await fixtureServer(OPEN, { fail: { "/v1/view/orderbook/SOL": 503 } }); });
  afterAll(() => srv.close());
  it("CLI exits 3 (no verdict) when Phoenix data is unavailable, and --json keeps the next positional", async () => {
    const home = mkdtempSync(join(tmpdir(), "reins-cli-"));
    const env = { ...process.env, PHOENIX_API: srv.url, REINS_HOME: home, REINS_TIERB_DIR: join(home, "x") };
    const r = await promisify(execFile)("node", [join(import.meta.dirname, "..", "src", "cli.mjs"), "plan", "--json", "SOL", "long", "250", "--lev", "5"], { env }).catch((e) => e);
    expect(r.code).toBe(3);
    const body = JSON.parse(r.stdout);
    expect(body).toMatchObject({ refused_by: "reins-unavailable", policyNote: expect.stringMatching(/bundled page preset/) });
  }, 30_000);
});
