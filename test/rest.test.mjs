import { describe, it, expect } from "vitest";
import { createPhoenixRest, PhoenixHttpError } from "../src/phoenix/rest.mjs";

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const fake = (...replies) => { const calls = []; const f = async (url, init) => { calls.push({ url, init }); const r = replies.shift(); if (r instanceof Error) throw r; return r; }; f.calls = calls; return f; };

describe("phoenix rest client", () => {
  it("GETs the documented path and keeps evidence fields", async () => {
    const f = fake(reply(200, { active: true, gated: true }));
    const px = createPhoenixRest({ base: "https://x", fetchImpl: f, now: () => new Date("2026-12-05T00:00:00Z") });
    const r = await px.exchangeStatus();
    expect(f.calls[0].url).toBe("https://x/v1/view/exchange/status");
    expect(r).toMatchObject({ status: 200, method: "GET", fetchedAt: "2026-12-05T00:00:00.000Z", body: { gated: true } });
  });
  it("encodes symbols in the path", async () => {
    const f = fake(reply(200, {}));
    await createPhoenixRest({ base: "https://x", fetchImpl: f }).nextCalendarTransition("A/B");
    expect(f.calls[0].url).toBe("https://x/v1/market/A%2FB/next-market-calendar-transition");
  });
  it("retries once on 5xx, then succeeds", async () => {
    const f = fake(reply(502, "bad gateway"), reply(200, { ok: 1 }));
    const r = await createPhoenixRest({ base: "https://x", fetchImpl: f }).markets();
    expect(f.calls.length).toBe(2);
    expect(r.body).toEqual({ ok: 1 });
  });
  it("does not retry a 4xx and surfaces Phoenix's own message", async () => {
    const f = fake(reply(400, "Trader not found"), reply(200, {}));
    const px = createPhoenixRest({ base: "https://x", fetchImpl: f });
    await expect(px.buildIsolatedMarketOrderEnhanced({})).rejects.toBeInstanceOf(PhoenixHttpError);
    expect(f.calls.length).toBe(1);
    expect(JSON.parse(f.calls[0].init.body)).toEqual({});
  });
  it("retries a network error once, then throws it", async () => {
    const f = fake(new TypeError("fetch failed"), new TypeError("fetch failed"));
    await expect(createPhoenixRest({ base: "https://x", fetchImpl: f }).markets()).rejects.toThrow("fetch failed");
    expect(f.calls.length).toBe(2);
  });
});

// One env-gated live call (REINS_LIVE=1): the same keyless read a judge's browser triggers.
describe.runIf(process.env.REINS_LIVE === "1")("phoenix live (mainnet, read-only)", () => {
  it("exchange status answers with the gated flag", async () => {
    const r = await createPhoenixRest().exchangeStatus();
    expect(r.status).toBe(200);
    expect(typeof r.body.gated).toBe("boolean");
  });
});
