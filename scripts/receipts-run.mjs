#!/usr/bin/env node
// Tier B receipts run: real Phoenix mainnet orders placed ONLY through Reins' MCP tools, by a scripted MCP client
// (not an LLM). It spawns `node src/cli.mjs mcp` exactly as an agent client would and calls the same tools.
// Needs the human's Tier B files (~/.config/reins/phoenix-mainnet.json + TIER_B_OK) and the owner-pinned policy.
// Every step, every tool result and the server's journal land in evidence/receipts/<run>/. Stops at the first
// unexpected result (a failed send, an unverified fill, a breach, a position left open). Never deposits or withdraws.
//
//   SOLANA_RPC_URL=<mainnet rpc> node scripts/receipts-run.mjs [--policy ~/.reins/policy.json]
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createSolanaRpc, address } from "@solana/kit";
import { tierBStatus } from "../src/tierb.mjs";
import { loadSigner } from "../src/phoenix/tx.mjs";

const HERE = join(import.meta.dirname, "..");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const POLICY = arg("--policy", join(homedir(), ".reins", "policy.json"));
const RUN = `tierb-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}`;
const OUT = join(HERE, "evidence", "receipts", RUN);
const MIN_FEE_LAMPORTS = 6_000_000; // stop before the agent key runs short of SOL for fees + one subaccount rent

const tb = tierBStatus();
if (!tb.enabled) { console.error(`Tier B is not enabled: ${tb.reason}`); process.exit(2); }
if (!existsSync(POLICY)) { console.error(`no policy at ${POLICY}`); process.exit(2); }
mkdirSync(OUT, { recursive: true });
const scrub = (s) => String(s).replace(/(api[_-]?key|token)=[^&\s"']+/gi, "$1=<redacted>").split(homedir()).join("~");
const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
const agent = (await loadSigner(tb.keyPath)).address; // public address only

const transport = new StdioClientTransport({
  command: process.execPath, args: [join(HERE, "src", "cli.mjs"), "mcp"], cwd: HERE, stderr: "pipe",
  env: { ...process.env, REINS_POLICY: POLICY, REINS_JOURNAL: join(OUT, "journal.jsonl"), REINS_CLIENT: "receipts-run (scripted MCP client, not an LLM)" },
});
const client = new Client({ name: "reins-receipts-run", version: "1.0.0" });
await client.connect(transport);

const steps = [];
const lamports = async () => Number((await rpc.getBalance(address(agent), { commitment: "confirmed" }).send()).value);
const call = async (label, name, args = {}) => {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const raw = r.content?.[0]?.text ?? "";
  let body; try { body = JSON.parse(raw); } catch { body = raw; }
  const step = { n: steps.length + 1, label, tool: name, args, isError: Boolean(r.isError), ms: Date.now() - t0, at: new Date().toISOString(), result: body };
  steps.push(step);
  const v = typeof body === "object" ? body.verdict : null;
  const rules = typeof body === "object" ? (body.violations ?? []).map((x) => x.rule).join(",") : "";
  console.log(`${String(step.n).padStart(2)} ${label.padEnd(34)} ${name.padEnd(14)} ${v ?? (r.isError ? "error" : "ok")}${rules ? ` [${rules}]` : ""}${body?.signature ? ` ${body.signature.slice(0, 12)}…` : ""}`);
  return body;
};
const save = (status, why = null) => {
  const s = { run: RUN, status, why, client: "receipts-run (scripted MCP client, not an LLM)", policy: POLICY.replace(homedir(), "~"), tierB: { maxUsd: tb.maxUsd, owner: tb.owner, positionAuthority: agent, pdaIndex: tb.pdaIndex }, startedAt: steps[0]?.at ?? null, finishedAt: new Date().toISOString(), steps };
  writeFileSync(join(OUT, "transcript.json"), scrub(JSON.stringify(s, null, 1)) + "\n");
  const jp = join(OUT, "journal.jsonl"); // the server writes absolute paths (policy source); keep the home dir out
  let jtext = null; try { jtext = readFileSync(jp, "utf8"); } catch { /* no journal yet */ }
  if (jtext != null) writeFileSync(jp, scrub(jtext));
};
const stop = async (why) => {
  console.error(`STOP: ${why}`);
  save("stopped", why);
  await client.close();
  process.exit(1);
};
const expectRefused = async (label, body, rule) => {
  if (body?.verdict !== "refused") await stop(`${label}: expected a refusal, got ${body?.verdict ?? JSON.stringify(body).slice(0, 200)}`);
  if (rule && !(body.violations ?? []).some((v) => v.rule === rule)) console.log(`   note: refused by ${(body.violations ?? []).map((v) => v.rule).join(",")} (expected ${rule})`);
};
const openClose = async (k, symbol, notionalUsd, leverage) => {
  const sol = await lamports();
  if (sol < MIN_FEE_LAMPORTS) await stop(`agent key has ${sol} lamports, under the ${MIN_FEE_LAMPORTS} floor for fees + rent`);
  const p = await call(`O${k} plan ${symbol} $${notionalUsd} ${leverage}x`, "plan_order", { symbol, side: "long", notionalUsd, leverage });
  if (p.verdict !== "cleared") await stop(`O${k}: plan not cleared (${(p.violations ?? []).map((v) => v.rule).join(",")})`);
  const o = await call(`O${k} place ${symbol}`, "place_order", { plan_id: p.plan_id });
  if (o.verdict !== "placed") await stop(`O${k}: place returned ${o.verdict} (${o.detail ?? (o.violations ?? []).map((v) => v.rule).join(",")})`);
  const pf = o.liquidationCheck?.postFill;
  if (o.liquidationCheck?.autoClose) await stop(`O${k}: Reins auto-closed the position (${o.liquidationCheck.autoClose.verdict}); see transcript`);
  if (pf && (pf.status !== "verified" || pf.breach)) await stop(`O${k}: post-fill check ${pf.status}${pf.breach ? " BREACH" : ""}`);
  console.log(`   liq: builder ${o.liquidationCheck?.builderEstimateUsd ?? "none"} · local ${o.liquidationCheck?.localEstimateUsd} · Phoenix state ${pf?.phoenixStateLiqUsd} (${pf?.phoenixStateDistancePct} %) · Hawkeye ${pf?.hawkeye?.liquidationPriceUsd ?? pf?.hawkeye?.err} (${pf?.hawkeyeDistancePct} %)`);
  return { p, o };
};
const closeIt = async (k, symbol) => {
  const c = await call(`C${k} close ${symbol}`, "close_position", { symbol });
  if (c.verdict !== "closed") await stop(`C${k}: close returned ${c.verdict} (${c.detail ?? (c.violations ?? []).map((v) => v.rule).join(",")})`);
  if (c.remainingLots) await stop(`C${k}: ${c.remainingLots} lots of ${symbol} still open after the close`);
  return c;
};

console.log(`run ${RUN} · Tier B budget $${tb.maxUsd} · agent ${agent} · ${await lamports()} lamports`);
await call("policy (read-only)", "policy");
await call("cancel_all before (read)", "cancel_all");
await call("close_position with nothing open", "close_position", { symbol: "SOL" });
// Refusals (real Phoenix data, nothing signed).
await expectRefused("R1", await call("R1 plan TSLA $20 2x (weekend)", "plan_order", { symbol: "TSLA", side: "long", notionalUsd: 20, leverage: 2 }), "marketClosed");
await expectRefused("R2", await call("R2 plan SOL $500 10x", "plan_order", { symbol: "SOL", side: "long", notionalUsd: 500, leverage: 10 }), "maxNotionalUsd");
await expectRefused("R3", await call("R3 plan SOL $40 10x", "plan_order", { symbol: "SOL", side: "long", notionalUsd: 40, leverage: 10 }), "minLiqDistancePct");
await expectRefused("R4", await call("R4 plan SOL short $20 2x", "plan_order", { symbol: "SOL", side: "short", notionalUsd: 20, leverage: 2 }), "tierBShortUnbounded");
// 1: open SOL, then refusals that need an open position / a used plan.
const o1 = await openClose(1, "SOL", 20, 2);
await expectRefused("R5", await call("R5 place the same plan_id again", "place_order", { plan_id: o1.p.plan_id }), "planUsed");
await expectRefused("R6", await call("R6 plan BTC $40 2x (SOL open)", "plan_order", { symbol: "BTC", side: "long", notionalUsd: 40, leverage: 2 }), "tierBBudget");
await closeIt(1, "SOL");
await openClose(2, "BTC", 20, 2); await closeIt(2, "BTC");
await openClose(3, "ETH", 20, 3); await closeIt(3, "ETH");
await openClose(4, "SOL", 25, 3); await closeIt(4, "SOL");
// R7: a cleared plan left past its TTL.
const p7 = await call("R7 plan SOL $20 2x (then wait)", "plan_order", { symbol: "SOL", side: "long", notionalUsd: 20, leverage: 2 });
if (p7.verdict === "cleared") {
  await new Promise((r) => setTimeout(r, (Date.parse(p7.expiresAt ?? 0) || Date.now() + 61_000) - Date.now() + 2_000));
  await expectRefused("R7", await call("R7 place after the plan TTL", "place_order", { plan_id: p7.plan_id }), "planExpired");
}
await openClose(5, "BTC", 20, 3); await closeIt(5, "BTC");
await openClose(6, "ETH", 20, 2); await closeIt(6, "ETH");
await call("cancel_all after (read)", "cancel_all");
await call("journal (last 60)", "journal", { limit: 60 });
console.log(`done · ${await lamports()} lamports left on the agent key`);
save("complete");
await client.close();
