import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, TOOL_NAMES } from "../src/server.mjs";
import { makeReins } from "./helpers/reins.mjs";
import { fixtureServer } from "./helpers/server.mjs";
import { OPEN } from "./helpers/facts.mjs";

const run = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "cli.mjs");

describe("MCP server (acceptance 6)", () => {
  let client, ctx;
  beforeAll(async () => {
    ctx = makeReins();
    const server = createServer({ reins: ctx.reins, px: ctx.px, client: "test-agent" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
  });
  it("lists exactly the agents.md tools; no tool name or input schema can write the policy", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.name).not.toMatch(/set|write|update|edit|raise/i);
      for (const k of Object.keys(t.inputSchema.properties ?? {})) expect(k).not.toMatch(/^(policy|max|min|allowed|cap|block|earnings|daily)/i);
    }
    expect(tools.find((t) => t.name === "plan_order").description).toMatch(/REFUSAL CONTRACT/);
  });
  it("plan_order refusal comes back as a tool error carrying violations + fits; cleared carries a plan_id", async () => {
    const bad = await client.callTool({ name: "plan_order", arguments: { symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 } });
    expect(bad.isError).toBe(true);
    const body = JSON.parse(bad.content[0].text);
    expect(body.violations[0].rule).toBe("minLiqDistancePct");
    const o = body.fits.options[0];
    const ok = await client.callTool({ name: "plan_order", arguments: { symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage } });
    expect(ok.isError).toBeFalsy();
    const plan = JSON.parse(ok.content[0].text);
    const placed = await client.callTool({ name: "place_order", arguments: { plan_id: plan.plan_id } });
    expect(JSON.parse(placed.content[0].text).status).toBe("would-place (no funded account)");
    const again = await client.callTool({ name: "place_order", arguments: { plan_id: plan.plan_id } });
    expect(JSON.parse(again.content[0].text).violations[0].rule).toBe("planUsed");
  });
  it("policy is read-only and reports its pinned hash; journal shows the rows with the client label", async () => {
    const p = JSON.parse((await client.callTool({ name: "policy", arguments: {} })).content[0].text);
    expect(p).toMatchObject({ intact: true, editableBy: expect.stringMatching(/user only/) });
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    const j = JSON.parse((await client.callTool({ name: "journal", arguments: { limit: 50 } })).content[0].text);
    expect(j.rows.every((r) => r.client === "test-agent")).toBe(true);
    expect(j.rows.map((r) => r.kind)).toEqual(expect.arrayContaining(["refusal", "plan", "place"]));
  });
  it("close_position / cancel_all refuse without the human's Tier B files", async () => {
    const r = await client.callTool({ name: "close_position", arguments: { symbol: "SOL" } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).violations[0].rule).toBe("tierBNotEnabled");
  });
  it("markets lists every captured Phoenix market with calendar state per its own calendar id", async () => {
    const r = JSON.parse((await client.callTool({ name: "markets", arguments: {} })).content[0].text);
    expect(r.count).toBe(115);
    const gold = r.markets.find((m) => m.symbol === "GOLD");
    expect(gold).toMatchObject({ kind: "commodity", calendarId: "cme_commodities", calendarState: "afterHours" });
    expect(r.markets.find((m) => m.symbol === "SOL").calendarState).toMatch(/no calendar/);
    const closed = JSON.parse((await client.callTool({ name: "markets", arguments: { closed: true } })).content[0].text);
    expect(closed.markets.every((m) => m.calendarState !== "open")).toBe(true);
  });
});

describe("reins CLI against a local replay of captured Phoenix data", () => {
  let srv, env;
  beforeAll(async () => {
    srv = await fixtureServer(OPEN);
    const home = mkdtempSync(join(tmpdir(), "reins-cli-"));
    env = { ...process.env, PHOENIX_API: srv.url, REINS_HOME: home, REINS_TIERB_DIR: join(home, "no-tier-b") };
  });
  afterAll(() => srv.close());
  const cli = (args) => run("node", [CLI, ...args], { env }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  it("plan: refused → exit 2 with the rule and what fits; cleared → exit 0 with a plan_id", async () => {
    const r = await cli(["plan", "SOL", "long", "500", "--lev", "10"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/minLiqDistancePct/);
    expect(r.stdout).toMatch(/fits: SOL long \$250 at 5×/);
    const ok = await cli(["plan", "SOL", "long", "250", "--lev", "5", "--json"]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout).plan_id).toMatch(/-/);
  });
  it("acceptance 3 shape: a closed market exits 2 with exactly one violation marketClosed and Phoenix's utcNextTransition", { timeout: 30_000 }, async () => {
    const closed = JSON.parse((await cli(["markets", "--closed", "--json"])).stdout).markets;
    const sym = closed.find((m) => m.symbol === "GOLD").symbol; // the closed market captured in this fixture set
    const r = await cli(["plan", sym, "long", "250", "--lev", "5", "--json"]);
    expect(r.code).toBe(2);
    const body = JSON.parse(r.stdout);
    expect(body.violations.map((v) => v.rule)).toEqual(["marketClosed"]);
    expect(body.violations[0].utcNextTransition).toBe(closed.find((m) => m.symbol === sym).utcNextTransition);
  });
  it("demo-order: picks the live ladder rung and exits 2 (refused as designed)", { timeout: 30_000 }, async () => {
    const r = await cli(["demo-order"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/hero ladder rung 1: REFUSED · MARKET CLOSED/);
  });
  it("bad usage exits 1; policy prints the bundled preset and its hash when the user has none", async () => {
    expect((await cli(["plan", "SOL"])).code).toBe(1);
    const p = await cli(["policy"]);
    expect(p.code).toBe(0);
    expect(p.stdout).toMatch(/bundled page preset/);
  });
  it("an invalid user policy makes the CLI refuse (fail closed), not fall back", async () => {
    const bad = join(env.REINS_HOME, "bad.json");
    writeFileSync(bad, "{\"version\":2}");
    const r = await cli(["plan", "SOL", "long", "250", "--lev", "5", "--policy", bad, "--json"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).violations[0].rule).toBe("policyInvalid");
  });
});
