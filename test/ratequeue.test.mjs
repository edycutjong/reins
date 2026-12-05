import { describe, it, expect } from "vitest";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";

describe("Phoenix public rate limit on a shared server", () => {
  it("refuses to queue a caller past maxWaitMs and says why (no verdict beats a 30 s hang)", async () => {
    const f = async () => new Response("[]", { status: 200 });
    const px = createPhoenixRest({ base: "https://x", fetchImpl: f, limit: { burst: 2, perSec: 1 }, maxWaitMs: 1500, wait: async () => {} });
    await px.markets();
    await px.exchangeStatus();
    await px.fundingRates("A"); // third request: ~1 s of queue, inside the 1.5 s allowance
    await expect(px.fundingRates("B").then(() => px.fundingRates("C"))).rejects.toMatchObject({ status: 429, message: expect.stringContaining("saturated") });
  });
  it("without maxWaitMs the caller waits (CLI and MCP behaviour is unchanged)", async () => {
    const f = async () => new Response("[]", { status: 200 });
    const waits = [];
    const px = createPhoenixRest({ base: "https://x", fetchImpl: f, limit: { burst: 1, perSec: 1 }, wait: async (ms) => { waits.push(ms); } });
    await px.markets(); await px.exchangeStatus();
    expect(waits.length).toBeGreaterThan(0);
  });
});
