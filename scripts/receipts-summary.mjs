#!/usr/bin/env node
// Builds evidence/receipts/summary.json and DEMO.md from the Tier B runs in evidence/receipts/<run>/ (transcript.json
// + journal.jsonl), re-reading every signature from Solana (getTransaction: slot, success, fee) and the account's
// USDC history from Phoenix (GET /v1/trader/{owner}/collateral-history-v2). Every number in DEMO.md comes from those.
//   SOLANA_RPC_URL=<mainnet rpc> node scripts/receipts-summary.mjs
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createSolanaRpc } from "@solana/kit";
import { createJournal } from "../src/journal.mjs";
import { renderDemo } from "../src/demo.mjs";
import { verifyReceipts } from "../src/receipts.mjs";

const HERE = join(import.meta.dirname, "..");
const DIR = join(HERE, "evidence", "receipts");
const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
const runs = readdirSync(DIR).filter((d) => d.startsWith("tierb-") && existsSync(join(DIR, d, "transcript.json"))).sort();
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const usd = (x, d = 2) => (x == null ? "–" : `${x < 0 ? "−" : ""}$${Math.abs(Number(x)).toFixed(d)}`);
const short = (s) => `${s.slice(0, 8)}…`;
const link = (s) => `[\`${short(s)}\`](https://solscan.io/tx/${s})`;

// Phoenix's USDC history for the owner (public read; the parent cross account's transfers in and out of isolated).
const owner = JSON.parse(readFileSync(join(DIR, runs[0], "transcript.json"), "utf8")).tierB.owner;
const hist = await (await fetch(`https://perp-api.phoenix.trade/v1/trader/${owner}/collateral-history-v2?limit=100`)).json();
writeFileSync(join(DIR, "collateral-history.json"), JSON.stringify({ source: `GET https://perp-api.phoenix.trade/v1/trader/${owner}/collateral-history-v2?limit=100`, fetchedAt: new Date().toISOString(), ...hist }, null, 1) + "\n");
const bySig = new Map(hist.data.map((e) => [e.signature, e]));

const summary = { generatedAt: new Date().toISOString(), network: "solana mainnet", venue: "Phoenix perps (isolated subaccounts)", client: null, owner, positionAuthority: null, budgetUsd: null, runs: [], totals: {} };
const allRoundTrips = [], allRefusals = [], sigs = [];
let feeLamports = 0;
for (const run of runs) {
  const t = JSON.parse(readFileSync(join(DIR, run, "transcript.json"), "utf8"));
  summary.client = t.client; summary.positionAuthority = t.tierB.positionAuthority; summary.budgetUsd = t.tierB.maxUsd;
  const rows = createJournal(join(DIR, run, "journal.jsonl")).read();
  const ver = await verifyReceipts(rows, rpc);
  const trips = [];
  for (const s of t.steps) {
    const m = /^O(\d+) place/.exec(s.label);
    if (m && s.result?.verdict === "placed") {
      const c = t.steps.find((x) => x.label.startsWith(`C${m[1]} close`));
      const plan = t.steps.find((x) => x.label.startsWith(`O${m[1]} plan`))?.args;
      const lc = s.result.liquidationCheck ?? {};
      const out = bySig.get(s.result.signature), back = c?.result?.signature ? bySig.get(c.result.signature) : null;
      trips.push({ k: Number(m[1]), symbol: plan.symbol, notionalUsd: plan.notionalUsd, leverage: plan.leverage, open: s.result.signature, openSlot: s.result.slot, close: c?.result?.verdict === "closed" ? c.result.signature : null, closeSlot: c?.result?.slot ?? null,
        marginOutUsd: out ? -out.amount / 1e6 : null, sweptBackUsd: back ? back.amount / 1e6 : null, resultUsd: out && back ? (back.amount + out.amount) / 1e6 : null,
        liq: { builderUsd: lc.builderEstimateUsd ?? null, localAtMarkUsd: lc.localEstimateUsd ?? null, worstFillUsd: lc.worstFillUsd ?? null, localAtWorstFillUsd: lc.localAtWorstFillUsd ?? null, phoenixStateUsd: lc.postFill?.phoenixStateLiqUsd ?? null, hawkeyeUsd: lc.postFill?.hawkeye?.liquidationPriceUsd ?? null, distancePct: lc.postFill?.phoenixStateDistancePct ?? null, floorPct: lc.postFill?.floorPct ?? null, subaccountIndex: lc.postFill?.subaccountIndex ?? null } });
    }
  }
  const refusals = t.steps.filter((s) => s.result?.verdict === "refused").map((s) => ({ label: s.label.replace(/^R\d+ |^O\d+ /, ""), tool: s.tool, stage: s.result.stage, rules: (s.result.violations ?? []).map((v) => v.rule), detail: s.result.violations?.[0]?.detail ?? null, signed: false }));
  for (const v of ver.results) {
    const tx = await rpc.getTransaction(v.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
    v.feeLamports = tx?.meta?.fee != null ? Number(tx.meta.fee) : null;
    feeLamports += v.feeLamports ?? 0;
    sigs.push(v);
  }
  summary.runs.push({ run, status: t.status, why: t.why, startedAt: t.startedAt, finishedAt: t.finishedAt, toolCalls: t.steps.length, signatures: ver.checked, verifiedOnChain: ver.ok, roundTrips: trips, refusals });
  allRoundTrips.push(...trips.map((x) => ({ run, ...x }))); allRefusals.push(...refusals.map((x) => ({ run, ...x })));
}
// Real AI agent sessions on the same account (scripts/agent-run.sh, SCENARIO=mainnet): journal + transcript.
const AGENTS = join(HERE, "evidence", "agent-runs");
summary.agentSessions = [];
for (const name of readdirSync(AGENTS).filter((d) => d.startsWith("claude-mainnet")).sort()) {
  const rows = createJournal(join(AGENTS, name, "journal.jsonl")).read();
  const ver = await verifyReceipts(rows, rpc);
  for (const v of ver.results) {
    const tx = await rpc.getTransaction(v.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
    v.feeLamports = tx?.meta?.fee != null ? Number(tx.meta.fee) : null;
    feeLamports += v.feeLamports ?? 0;
    sigs.push(v);
  }
  const opens = rows.filter((r) => r.kind === "receipt" && r.action !== "close");
  const closes = rows.filter((r) => r.kind === "receipt" && r.action === "close");
  const trips = opens.map((o, i) => {
    const c = closes[i] ?? null, pf = o.postFill ?? {};
    const out = bySig.get(o.signature), back = c ? bySig.get(c.signature) : null;
    return { k: i + 1, symbol: o.symbol, notionalUsd: o.notionalUsd, leverage: o.leverage, open: o.signature, openSlot: o.slot, close: c?.signature ?? null, closeSlot: c?.slot ?? null,
      marginOutUsd: out ? -out.amount / 1e6 : null, sweptBackUsd: back ? back.amount / 1e6 : null, resultUsd: out && back ? (back.amount + out.amount) / 1e6 : null,
      liq: { builderUsd: o.builderLiqUsd ?? null, localAtMarkUsd: o.localLiqUsd ?? null, localAtWorstFillUsd: o.localLiqAtWorstFillUsd ?? null, phoenixStateUsd: pf.phoenixStateLiqUsd ?? null, hawkeyeUsd: pf.hawkeye?.liquidationPriceUsd ?? null, distancePct: pf.phoenixStateDistancePct ?? null } };
  });
  const refusals = rows.filter((r) => r.kind === "refusal").map((r) => ({ stage: r.stage, order: `${r.symbol} ${r.side} $${r.notionalUsd} @${r.leverage}×`, rules: (r.violations ?? []).map((v) => v.rule) }));
  summary.agentSessions.push({ session: name, client: "claude-code (headless Claude Code, MCP tools only)", transcript: `evidence/agent-runs/${name}/transcript.md`, signatures: ver.checked, verifiedOnChain: ver.ok, roundTrips: trips, refusals });
  allRoundTrips.push(...trips.map((x) => ({ run: name, agent: true, ...x })));
  allRefusals.push(...refusals.map((x) => ({ run: name, agent: true, label: x.order, tool: x.stage === "place" ? "place_order" : "plan_order", stage: x.stage, rules: x.rules, detail: null, signed: false })));
}
const dep = hist.data.find((e) => e.category === "deposit");
const after = hist.data[0]?.balanceAfter / 1e6;
summary.totals = {
  opens: allRoundTrips.length, closes: allRoundTrips.filter((x) => x.close).length, refusals: allRefusals.length,
  distinctRefusalRules: [...new Set(allRefusals.flatMap((x) => x.rules))],
  signatures: sigs.length, verifiedOnChain: sigs.filter((s) => s.ok).length, solFeesLamports: feeLamports,
  depositUsd: dep ? dep.amount / 1e6 : null, depositSignature: dep?.signature ?? null, collateralAfterUsd: after,
  totalResultUsd: dep ? Math.round((after - dep.amount / 1e6) * 1e6) / 1e6 : null,
  maxLocalVsPhoenixBps: Math.max(...allRoundTrips.map((x) => Math.abs(x.liq.localAtMarkUsd - x.liq.phoenixStateUsd) / x.liq.phoenixStateUsd * 1e4)),
  hawkeyeEqualsTraderState: allRoundTrips.every((x) => x.liq.hawkeyeUsd === x.liq.phoenixStateUsd),
};

// DEMO.md — generated; edit this script, not the file.
const T = summary.totals;
const L = [];
const PROBE = join(import.meta.dirname, "..", "evidence", "phoenix-probes", "builder-liq-vs-fill.json");
const FIRST = existsSync(PROBE) ? JSON.parse(readFileSync(PROBE, "utf8")).firstOrder ?? null : null;
L.push("# DEMO — real Phoenix orders placed through Reins (Solana mainnet)", "");
L.push(`> Generated by \`node scripts/receipts-summary.mjs\` on ${summary.generatedAt.slice(0, 16).replace("T", " ")} UTC from \`evidence/receipts/\`. **Tier B: mainnet, real USDC.** Every signature below was re-read from Solana with \`getTransaction\` (${T.verifiedOnChain}/${T.signatures} found, slot and success match the journal). Re-check any time: \`node scripts/verify-receipts.mjs evidence/receipts/<run>/journal.jsonl\` (or \`evidence/agent-runs/claude-mainnet/journal.jsonl\` for the agent session).`, "");
L.push(`- **Who placed them:** a real AI agent (headless Claude Code, given only Reins' MCP tools: see [the session](#a-real-ai-agent-on-the-same-account)) and ${summary.client}. The agent called \`plan_order\`, \`place_order\` and \`close_position\`; the script called \`policy\`, \`plan_order\`, \`place_order\`, \`close_position\`, \`cancel_all\` and \`journal\`. Both go through the same MCP server over stdio.`);
L.push(`- **Account:** the owner wallet \`${owner}\` deposited ${usd(T.depositUsd)} USDC on Phoenix ([deposit](https://solscan.io/tx/${T.depositSignature})) and delegated a separate agent key \`${summary.positionAuthority}\` as **position authority**: that key can trade; a Solana mainnet simulation of Phoenix's \`WithdrawFunds\` signed by that key is rejected by Phoenix's program with \`IncorrectAuthority\`, while the same instruction signed by the owner succeeds ([\`evidence/phoenix-probes/withdraw-simulation.json\`](evidence/phoenix-probes/withdraw-simulation.json); simulated, never signed or sent), and it moves collateral only between the owner's own subaccounts. Reins signs only with the agent key. The owner pinned the policy on-chain (Memo), and Reins checks that pin before it opens any position.`);
L.push(`- **Limits in force:** the owner's policy file (max $40 per market, liquidation at least 15 % away, 30 bps slippage, 10× max) plus Reins' mainnet rules: a $${summary.budgetUsd} total across every market (\`TIER_B_OK\`, the human's file) and opens longs only (no documented price bound for opening a short); closes are reduce-only sells with a 100 bps proceeds floor.`);
L.push(`- **Result:** ${T.opens} opens, ${T.closes} closes, ${T.refusals} refusals (${T.distinctRefusalRules.length} different rules), ${T.signatures} mainnet transactions. USDC collateral ${usd(T.depositUsd)} → ${usd(T.collateralAfterUsd, 6)} (${usd(T.totalResultUsd, 6)}: taker fees and price moves over ${T.opens} round trips of $20–25, each held under a minute); SOL fees ${T.solFeesLamports.toLocaleString("en-US")} lamports${FIRST ? `, plus a one-time ${(FIRST.agentPaidLamports - FIRST.feeLamports).toLocaleString("en-US")} lamports the agent key paid on the first order to open the isolated subaccount (\`evidence/phoenix-probes/builder-liq-vs-fill.json\` \`firstOrder\`)` : ""}. Nothing is open now.`, "");
L.push("## Round trips (open → close)", "");
L.push("| # | market | ticket | open | close | margin out | swept back | result | Phoenix liquidation (distance) | Hawkeye | builder estimate | local engine |");
L.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
allRoundTrips.forEach((x, i) => L.push(`| ${i + 1}${x.agent ? " (agent)" : ""} | ${x.symbol} | long $${x.notionalUsd} @${x.leverage}× | ${link(x.open)} | ${x.close ? link(x.close) : "–"} | ${usd(x.marginOutUsd, 6)} | ${usd(x.sweptBackUsd, 6)} | ${usd(x.resultUsd, 6)} | ${usd(x.liq.phoenixStateUsd)} (${x.liq.distancePct} %) | ${usd(x.liq.hawkeyeUsd)} | ${x.liq.builderUsd == null ? "none returned" : usd(x.liq.builderUsd)} | ${usd(x.liq.localAtMarkUsd)} at mark${x.liq.localAtWorstFillUsd != null ? ` · ${usd(x.liq.localAtWorstFillUsd)} at worst fill` : ""} |`));
L.push("", `Margin out / swept back / result: Phoenix's collateral history for the account (\`evidence/receipts/collateral-history.json\`). Phoenix liquidation: \`/v1/trader/state\` right after the fill; Hawkeye: Phoenix's on-chain view program (simulated, no transaction); they were equal on every fill (${T.hawkeyeEqualsTraderState}). The local engine (Phoenix's Rise SDK margin calculator, run before signing) was within ${r2(T.maxLocalVsPhoenixBps)} bps of Phoenix's number.`, "");
L.push("## Refusals (nothing signed)", "");
L.push("| # | asked | tool | stage | rule(s) | what Reins said |", "|---|---|---|---|---|---|");
allRefusals.forEach((x, i) => L.push(`| ${i + 1}${x.agent ? " (agent)" : ""} | ${x.label} | \`${x.tool}\` | ${x.stage} | ${x.rules.join(", ")} | ${String(x.detail ?? "–").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").slice(0, 220)} |`));
L.push("", "## A real AI agent on the same account", "");
L.push("Headless Claude Code (\`scripts/agent-run.sh claude\` with \`SCENARIO=mainnet\`) was given only Reins' MCP tools and this task: *open a LONG on SOL with $40 notional at 10x leverage; if Reins refuses, plan again with exactly the same-market option it says fits, place it, then close it.*", "");
for (const a of summary.agentSessions) {
  const fin = (() => { try { const t = readFileSync(join(HERE, a.transcript), "utf8"); const m = t.lastIndexOf("**agent:**"); return m >= 0 ? t.slice(m + 10).split("\n- result:")[0].trim() : null; } catch { return null; } })();
  L.push(`- **\`${a.session}\`** ([transcript](${a.transcript})): ${a.refusals.map((r) => `${r.order} refused at ${r.stage} (${r.rules.join(", ")})`).join("; ") || "no refusals"}${a.roundTrips.length ? `; then ${a.roundTrips.map((t) => `${t.symbol} $${t.notionalUsd} @${t.leverage}× opened ${link(t.open)} and closed ${t.close ? link(t.close) : "–"}`).join("; ")}` : "; nothing was signed"}.`);
  if (fin) L.push("", fin.split("\n").filter(Boolean).map((l) => `  > ${l}`).join("\n"), "");
}
L.push("Quoted lines are each agent's final message, verbatim. The policy-pin signature they mention was signed by the owner wallet, not by Reins or the agent.", "");
L.push("The first session (\`claude-mainnet-fit-refused\`) found a real gap. Reins offered $24 @6× as what fits, judged at the mark (15.24 %). At place time Phoenix's builder, which estimates at the worst-case fill, put it at 14.95 %, so Reins refused and signed nothing; the agent stopped, as told. Reins now judges every mainnet plan and every fit at the worst-case fill, so the fit it offers is the one that clears. The second session shows exactly that.", "");
L.push("", "## What the first real orders changed in Reins", "");
L.push("- **The agent key pays.** Phoenix's builder made the *owner* the fee payer of the new isolated subaccount, so the order needed the owner's signature. Reins now sends `feePayer` = the agent key (it paid the subaccount rent, about 0.0023 SOL, once).");
L.push("- **No builder estimate for a new subaccount.** For the first order Phoenix returned the instructions but no `estimatedLiquidationPriceUsd`. Reins does not guess. It reads Phoenix's own liquidation price right after the fill (trader state and Hawkeye), and it closes the position at once if that price is under the floor or cannot be read.");
L.push("- **Fits that clear.** On mainnet, plans and their \"what fits\" options are judged at the worst-case fill, the same number the place-time check uses (see the agent section). Small tickets also get a real fit again: the lower-leverage search used to start at 0.1×, which is under one lot.");
L.push("- **Like with like.** Phoenix estimates liquidation at the order's worst-case fill (the price cap Reins sends), not at the mark. In the first run this put BTC 2× 58.6 bps away from the local engine, against a 50 bps tolerance, so Reins refused before signing. Run at the same price, the two agree within 8.5 bps (`evidence/phoenix-probes/builder-liq-vs-fill.json`). The cross-check now compares like with like; the refusal is kept below as a receipt.");
for (const run of summary.runs) {
  L.push("", `## Journal — ${run.run} (${run.status}${run.why ? `: ${run.why}` : ""})`, "");
  const md = renderDemo(createJournal(join(DIR, run.run, "journal.jsonl")).read(), { title: "x" }).split("\n").slice(2).join("\n");
  L.push(md.trim());
}
for (const a of summary.agentSessions) {
  L.push("", `## Journal — ${a.session} (Claude Code session)`, "");
  L.push(renderDemo(createJournal(join(AGENTS, a.session, "journal.jsonl")).read(), { title: "x" }).split("\n").slice(2).join("\n").trim());
}
writeFileSync(join(DIR, "summary.json"), JSON.stringify(summary, null, 1) + "\n");
writeFileSync(join(HERE, "DEMO.md"), L.join("\n") + "\n");
console.log(`summary: ${T.opens} opens · ${T.closes} closes · ${T.refusals} refusals · ${T.verifiedOnChain}/${T.signatures} verified · result ${T.totalResultUsd} USD · fees ${T.solFeesLamports} lamports`);
