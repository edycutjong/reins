#!/usr/bin/env node
// reins — a pre-trade guard for AI agents trading Phoenix perps.
//   reins plan <SYMBOL> <long|short> <notionalUsd> --lev <N> [--policy <file>] [--json]   exit 0 cleared · 2 refused · 3 no verdict · 1 error
//   reins markets [--closed] [--symbol S] [--json]
//   reins demo-order [--json]          the hero ladder rung that holds right now, planned live (exit 2 = refused as expected)
//   reins journal [--limit N] [--md [out.md]]
//   reins policy [--policy <file>]
//   reins mcp                          stdio MCP server for Claude Code / Codex CLI
//   reins pin --owner-key <path> [--network devnet|mainnet] [--revoke] [--policy <file>]   the OWNER signs a Memo
//             reins-policy:v1:<sha256 of the policy file> (or :revoke); `reins pin --check --owner <pubkey>` compares
//   reins delegate --owner <pubkey> [--agent <pubkey>] [--pda N]   unsigned DelegateTrader for the HUMAN to sign
//                  [--owner-key <path> --send]                      …or the human signs + sends it themselves
import { stampOf } from "./labels.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { buildReins, PRESETS } from "./reins.mjs";
import { listMarkets } from "./markets.mjs";
import { pickRung } from "./ladder.mjs";
import { renderDemo } from "./demo.mjs";
import { createJournal } from "./journal.mjs";

const argv = process.argv.slice(2);
// Boolean flags never take a value (so `--json TSLA` keeps TSLA as a positional); valued flags take the next word.
const BOOL = new Set(["json", "closed", "send", "revoke", "check"]);
const flag = (name) => { const i = argv.indexOf(`--${name}`); if (i === -1) return undefined; if (BOOL.has(name)) { argv.splice(i, 1); return true; } const v = argv[i + 1]; argv.splice(i, v && !v.startsWith("--") ? 2 : 1); return v && !v.startsWith("--") ? v : true; };
// Exit codes: 0 cleared · 2 refused (a verdict) · 3 no verdict (Phoenix data unavailable) · 1 usage/error.
const exitFor = (r) => (r.verdict === "cleared" ? 0 : r.refused_by === "reins-unavailable" ? 3 : 2);
const out = (s = "") => process.stdout.write(s + "\n");
const r2 = (x) => (x == null ? "–" : (Math.round(x * 100) / 100).toLocaleString("en-US"));
const USAGE = "usage: reins plan <SYMBOL> <long|short> <notionalUsd> --lev <N> [--policy <file>] [--json]\n       reins markets [--closed] [--symbol S] [--json] · reins demo-order [--json] · reins journal [--limit N] [--md [file]] · reins policy · reins mcp";

const ticket = (r) => {
  const c = r.card;
  out(`── ${stampOf(r)} ──${r.refused_by && r.refused_by !== "policy" ? ` (by ${r.refused_by})` : ""}`);
  out(r.tierLabel ?? "");
  if (c) {
    out(`  ${c.symbol} ${c.side} $${r2(c.notionalUsd)} at ${c.leverage}× · margin $${r2(c.marginUsd)} · mark $${r2(c.markPriceUsd)} · ${c.sizeBaseLots} base lots`);
    out(`  liquidation $${r2(c.liquidation.priceUsd)} (${r2(c.liquidation.distancePct)} % away) — ${c.liquidation.source}`);
    out(`  calendar ${c.calendar.configured ? `${c.calendar.currentState} → ${c.calendar.nextMarketState} at ${c.calendar.utcNextTransition}` : "none (24/7)"} · funding ${c.funding ? `${r2(c.funding.annualisedPct)} %/yr (${c.funding.payer})` : "–"} · slippage ${r2(c.slippage.bps)} bps · fee $${r2(c.takerFeeUsd)}`);
  }
  for (const v of r.violations ?? []) out(`  ✗ ${v.rule}: ${v.detail}${v.source ? `  [${v.source}${v.field ? ` · ${v.field}` : ""}]` : ""}`);
  const f = r.fits;
  if (f?.sameBet) out(`  → same bet: ${f.sameBet.symbol} ${f.sameBet.side} $${r2(f.sameBet.notionalUsd)} at ${f.sameBet.leverage}× — ${f.sameBet.how}`);
  if (f?.options?.length && f.kind === "markets") out(`  → ${f.note}`);
  if (f?.options?.length) for (const o of f.options) out(`  → ${o.differentAsset ? "different asset" : "fits"}: ${o.symbol} ${o.side} $${r2(o.notionalUsd)} at ${o.leverage}× (${o.differentAsset ? o.strategy.replace(/^different asset, /, "") : o.strategy}) — ${o.check.verdict}, liquidation ${r2(o.check.liqDistancePct)} % away`);
  else if (f?.reason) out(`  → fits: none — ${f.reason}`);
  if (r.plan_id) out(`  plan_id ${r.plan_id} (single use, expires ${r.expiresAt})`);
  if (c) out(`  sources: ${c.sources.map((s) => `${s.endpoint} ${s.status} @${s.fetchedAt}`).join(" · ")}`);
};

const main = async () => {
  const cmd = argv.shift();
  const json = Boolean(flag("json"));
  const policy = flag("policy");
  if (cmd === "plan") {
    const lev = flag("lev");
    const [symbol, side, notional] = argv;
    if (!symbol || !["long", "short"].includes(side) || !(Number(notional) > 0) || typeof lev !== "string" || !(Number(lev) > 0)) { console.error(USAGE); return 1; }
    const { reins, note } = buildReins({ mode: "cli", policy: PRESETS[policy] ? policy : policy });
    if (note && !json) process.stderr.write(`(policy: ${note})\n`);
    const r = await reins.plan({ symbol, side, notionalUsd: Number(notional), leverage: Number(lev) }, { client: "cli" });
    if (json) out(JSON.stringify(note ? { ...r, policyNote: note } : r, null, 2)); else ticket(r);
    return exitFor(r);
  }
  if (cmd === "markets") {
    const { px } = buildReins({ mode: "cli", policy });
    const symbol = flag("symbol");
    const r = await listMarkets(px, { symbol: typeof symbol === "string" ? symbol : undefined, closed: Boolean(flag("closed")) });
    if (json) { out(JSON.stringify(r, null, 2)); return 0; }
    out(`${r.count} Phoenix markets${r.markets.some((m) => m.calendarId) ? "" : ""} · ${r.source.fetchedAt}`);
    for (const m of r.markets) out(`  ${m.symbol.padEnd(8)} ${m.kind.padEnd(9)} ${String(m.calendarState).padEnd(24)} ${m.utcNextTransition ? `next ${m.nextMarketState} ${m.utcNextTransition}` : ""}  max ${m.maxLeverage}×${m.isolatedOnly ? " isolated-only" : ""}`);
    return 0;
  }
  if (cmd === "demo-order") {
    const { reins, px, note } = buildReins({ mode: "cli", policy });
    const pol = reins.policyStore.check();
    if (!pol.ok) { console.error(pol.detail); return 1; }
    const rung = await pickRung(px, pol.policy);
    const r = await reins.plan(rung.order, { client: "cli-demo-order" });
    if (json) { out(JSON.stringify({ rung, result: r, ...(note ? { policyNote: note } : {}) }, null, 2)); return exitFor(r); }
    if (note) process.stderr.write(`(policy: ${note})\n`);
    out(`hero ladder rung ${rung.rung}: ${rung.label} — ${rung.why}`);
    if (rung.rung1Returns) out(`rung 1 (a closed equity market) returns at ${rung.rung1Returns}`);
    ticket(r);
    return exitFor(r);
  }
  if (cmd === "journal") {
    const j = createJournal();
    const md = flag("md");
    const limit = Number(flag("limit") ?? 20);
    const rows = j.read();
    if (md) { const doc = renderDemo(rows); if (typeof md === "string") { writeFileSync(md, doc); out(`wrote ${md} (${rows.length} rows)`); } else out(doc); return 0; }
    for (const r of rows.slice(-limit)) out(JSON.stringify((({ sources, ...x }) => x)(r)));
    return 0;
  }
  if (cmd === "policy") {
    const { reins, note } = buildReins({ mode: "cli", policy });
    const c = reins.policyStore.check();
    if (note) out(`(policy: ${note})`);
    out(JSON.stringify(c.ok ? { path: c.path, sha256: c.hash, policy: c.policy } : c, null, 2));
    return c.ok ? 0 : 1;
  }
  if (cmd === "pin") {
    const network = flag("network") ?? "devnet";
    const revoke = flag("revoke") === true, check = flag("check") === true;
    const keyPath = flag("owner-key"), ownerArg = flag("owner");
    const pin = await import("./pin.mjs");
    if (!pin.NETWORKS[network]) { console.error("--network devnet|mainnet"); return 1; }
    const { reins, note } = buildReins({ mode: "cli", policy });
    const c = reins.policyStore.check();
    if (!c.ok) { console.error(c.detail ?? "policy unreadable"); return 1; }
    if (note) console.error(`(policy: ${note})`);
    const rpcUrl = network === "mainnet" ? process.env.SOLANA_RPC_URL || undefined : process.env.REINS_PIN_RPC || undefined;
    const { createSolanaRpc } = await import("@solana/kit");
    const rpc = createSolanaRpc(rpcUrl ?? pin.NETWORKS[network].rpc);
    let owner = typeof ownerArg === "string" ? ownerArg : null, signer = null;
    if (typeof keyPath === "string") { signer = await (await import("./phoenix/tx.mjs")).loadSigner(keyPath); owner = signer.address; }
    if (!owner) { console.error("usage: reins pin --owner-key <owner keypair> [--network devnet|mainnet] [--revoke]  ·  reins pin --check --owner <pubkey> [--network …]"); return 1; }
    let sent = null;
    if (!check) {
      if (!signer) { console.error("sending a pin needs --owner-key (the OWNER signs; an agent key must not)"); return 1; }
      const text = revoke ? pin.REVOKE : pin.pinMemo(c.hash);
      const r = await pin.sendPin({ rpc, signer, text });
      sent = { memo: text, policy: c.path, ...r, explorer: pin.NETWORKS[network].explorer(r.signature) };
      if (r.status !== "confirmed") { out(JSON.stringify({ network, owner, sent }, null, 2)); return 1; }
    }
    const latest = await pin.readLatestPin({ rpc, owner });
    const status = pin.pinStatus(latest, c.hash);
    out(JSON.stringify({ ...(sent ? { sent } : {}), check: status, network, owner, localSha256: c.hash, pinnedSha256: latest?.hash ?? null, revoked: latest?.revoked ?? false, signature: latest?.signature ?? null, explorer: latest?.signature ? pin.NETWORKS[network].explorer(latest.signature) : null }, null, 2));
    return status === "match" || (revoke && status === "revoked") ? 0 : 2;
  }
  if (cmd === "delegate") {
    const owner = flag("owner");
    let agent = flag("agent");
    const pda = Number(flag("pda") ?? 0);
    const ownerKey = flag("owner-key");
    const send = Boolean(flag("send"));
    const { tierBStatus } = await import("./tierb.mjs");
    if (typeof agent !== "string") {
      const t = tierBStatus();
      const { existsSync } = await import("node:fs");
      const keyPath = t.keyPath ?? `${(await import("./tierb.mjs")).tierBDir()}/phoenix-mainnet.json`;
      if (existsSync(keyPath)) agent = (await (await import("./phoenix/tx.mjs")).loadSigner(keyPath)).address; // address only
    }
    if (typeof owner !== "string" || typeof agent !== "string") { console.error("usage: reins delegate --owner <owner wallet pubkey> [--agent <agent pubkey>] [--pda N] [--owner-key <path> --send]"); return 1; }
    const { buildDelegate } = await import("./delegate.mjs");
    const d = await buildDelegate({ owner, agent, pdaIndex: pda });
    if (!send) {
      out(JSON.stringify({ unsigned: true, note: "the OWNER signs this; Reins never holds the owner key. After it lands, the agent key can trade portfolio " + pda + " but cannot withdraw, deposit or re-delegate.", owner, agent, traderPdaIndex: pda, signers: d.signers, instructions: d.view }, null, 2));
      return 0;
    }
    if (typeof ownerKey !== "string") { console.error("--send needs --owner-key <path to the owner keypair> (the human runs this, not the agent)"); return 1; }
    const { loadSigner, createExecutor, createRpc } = await import("./phoenix/tx.mjs");
    const signer = await loadSigner(ownerKey);
    if (signer.address !== owner) { console.error(`--owner-key is ${signer.address}, not --owner ${owner}`); return 1; }
    const ex = createExecutor({ px: null, rpc: createRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com"), signer });
    const kitToRest = (i) => ({ programId: i.programAddress, keys: i.accounts.map((a) => ({ pubkey: a.address, isSigner: a.role >= 2, isWritable: a.role === 1 || a.role === 3 })), data: [...i.data] });
    const r = await ex.send(d.instructions.map(kitToRest));
    out(JSON.stringify({ ...r, solscan: `https://solscan.io/tx/${r.signature}` }, null, 2));
    return r.txStatus === "confirmed" ? 0 : 1;
  }
  if (cmd === "mcp") {
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    const { createServer } = await import("./server.mjs");
    const { reins, px } = buildReins({ mode: "mcp", policy });
    const s = reins.policyStore.startError();
    if (s) console.error(`reins: ${s.message} — every order will be refused until this is fixed and Reins restarted`);
    await createServer({ reins, px }).connect(new StdioServerTransport());
    return null; // keep running
  }
  console.error(USAGE);
  return cmd ? 1 : 0;
};

main().then((code) => { if (code != null) process.exitCode = code; }, (e) => { console.error(`reins: ${e?.message ?? e}`); process.exitCode = 1; });
