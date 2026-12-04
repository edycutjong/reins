#!/usr/bin/env node
// reins — a pre-trade guard for AI agents trading Phoenix perps.
//   reins plan <SYMBOL> <long|short> <notionalUsd> --lev <N> [--policy <file>] [--json]   exit 0 cleared · 2 refused · 1 error
//   reins markets [--closed] [--symbol S] [--json]
//   reins demo-order [--json]          the hero ladder rung that holds right now, planned live (exit 2 = refused as expected)
//   reins journal [--limit N] [--md [out.md]]
//   reins policy [--policy <file>]
//   reins mcp                          stdio MCP server for Claude Code / Codex CLI
import { readFileSync, writeFileSync } from "node:fs";
import { buildReins, PRESETS } from "./reins.mjs";
import { listMarkets } from "./markets.mjs";
import { pickRung } from "./ladder.mjs";
import { renderDemo } from "./demo.mjs";
import { createJournal } from "./journal.mjs";

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); if (i === -1) return undefined; const v = argv[i + 1]; argv.splice(i, v && !v.startsWith("--") ? 2 : 1); return v && !v.startsWith("--") ? v : true; };
const out = (s = "") => process.stdout.write(s + "\n");
const r2 = (x) => (x == null ? "–" : (Math.round(x * 100) / 100).toLocaleString("en-US"));
const USAGE = "usage: reins plan <SYMBOL> <long|short> <notionalUsd> --lev <N> [--policy <file>] [--json]\n       reins markets [--closed] [--symbol S] [--json] · reins demo-order [--json] · reins journal [--limit N] [--md [file]] · reins policy · reins mcp";

const ticket = (r) => {
  const c = r.card;
  out(`${r.verdict === "cleared" ? "CLEARED" : "REFUSED"}${r.refused_by && r.refused_by !== "policy" ? ` (by ${r.refused_by})` : ""} · ${r.tierLabel ?? ""}`);
  if (c) {
    out(`  ${c.symbol} ${c.side} $${r2(c.notionalUsd)} at ${c.leverage}× · margin $${r2(c.marginUsd)} · mark $${r2(c.markPriceUsd)} · ${c.sizeBaseLots} base lots`);
    out(`  liquidation $${r2(c.liquidation.priceUsd)} (${r2(c.liquidation.distancePct)} % away) — ${c.liquidation.source}`);
    out(`  calendar ${c.calendar.configured ? `${c.calendar.currentState} → ${c.calendar.nextMarketState} at ${c.calendar.utcNextTransition}` : "none (24/7)"} · funding ${c.funding ? `${r2(c.funding.annualisedPct)} %/yr (${c.funding.payer})` : "–"} · slippage ${r2(c.slippage.bps)} bps · fee $${r2(c.takerFeeUsd)}`);
  }
  for (const v of r.violations ?? []) out(`  ✗ ${v.rule}: ${v.detail}${v.source ? `  [${v.source}${v.field ? ` · ${v.field}` : ""}]` : ""}`);
  const f = r.fits;
  if (f?.options?.length) for (const o of f.options) out(`  → fits: ${o.symbol} ${o.side} $${r2(o.notionalUsd)} at ${o.leverage}× (${o.strategy}) — ${o.check.verdict}, liquidation ${r2(o.check.liqDistancePct)} % away`);
  else if (f?.reason) out(`  → fits: none — ${f.reason}`);
  if (f?.sameMarketAt) out(`  → ${f.sameMarketAt.symbol} itself: ${f.sameMarketAt.state} at ${f.sameMarketAt.utc}`);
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
    if (!symbol || !["long", "short"].includes(side) || !(Number(notional) > 0) || !(Number(lev) > 0)) { console.error(USAGE); return 1; }
    const { reins, note } = buildReins({ mode: "cli", policy: PRESETS[policy] ? policy : policy });
    if (note && !json) out(`(policy: ${note})`);
    const r = await reins.plan({ symbol, side, notionalUsd: Number(notional), leverage: Number(lev) }, { client: "cli" });
    if (json) out(JSON.stringify(r, null, 2)); else ticket(r);
    return r.verdict === "cleared" ? 0 : 2;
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
    if (json) { out(JSON.stringify({ rung, result: r }, null, 2)); return r.verdict === "cleared" ? 0 : 2; }
    if (note) out(`(policy: ${note})`);
    out(`hero ladder rung ${rung.rung}: ${rung.label} — ${rung.why}`);
    if (rung.rung1Returns) out(`rung 1 (a closed equity market) returns at ${rung.rung1Returns}`);
    ticket(r);
    return r.verdict === "cleared" ? 0 : 2;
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
