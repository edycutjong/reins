#!/usr/bin/env node
// PHOENIX_FEEDBACK rows 11–13, re-measurable. Builds (never signs or sends) the Tier B order at several price caps and
// records where Phoenix's builder puts liquidation vs Rise's margin calculator at the same fill; re-reads the first real
// Tier B order from chain to show what the agent key paid. Needs the human's Tier B files (public addresses only).
//   SOLANA_RPC_URL=<mainnet rpc> node scripts/measure-builder-liq.mjs
import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSolanaRpc } from "@solana/kit";
import { priceUsdToTicksWithMarketParams } from "@ellipsis-labs/rise";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";
import { gatherFacts, assess } from "../src/phoenix/facts.mjs";
import { hypotheticalLiquidation } from "../src/phoenix/margin.mjs";
import { buildOrderRequest, loadSigner } from "../src/phoenix/tx.mjs";
import { tierBStatus } from "../src/tierb.mjs";

const HERE = join(import.meta.dirname, "..");
const t = tierBStatus();
if (!t.enabled) { console.error(t.reason); process.exit(2); }
const agent = (await loadSigner(t.keyPath)).address;
const px = createPhoenixRest({});
const policy = JSON.parse(readFileSync(join(HERE, "policies", "demo.json"), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = [];
for (const symbol of ["BTC", "SOL"]) {
  const facts = await gatherFacts(px, symbol, { fresh: true });
  const order = { symbol, side: "long", notionalUsd: 20, leverage: 2 };
  const a = assess(facts, order);
  const base = buildOrderRequest({ facts, order, a, policy, authority: t.owner, positionAuthority: agent, pdaIndex: t.pdaIndex, feePayer: agent });
  for (const bps of [0, 5, 30, 100]) {
    const fill = facts.markPriceUsd * (1 + bps / 1e4);
    const req = { ...base, maxPriceInTicks: Number(priceUsdToTicksWithMarketParams(fill, { tickSize: facts.restMarket.tickSize, baseLotsDecimals: facts.baseLotsDecimals })) };
    const r = await px.buildIsolatedMarketOrderEnhanced(req);
    const local = hypotheticalLiquidation({ market: facts.restMarket, markPriceUsd: facts.markPriceUsd, side: "bid", notionalUsd: 20, collateralUsd: 10, priceUsd: fill }).liquidationPriceUsd;
    const builder = r.body.estimatedLiquidationPriceUsd ?? null;
    rows.push({ symbol, markPriceUsd: facts.markPriceUsd, capBpsOverMark: bps, builderEstimateUsd: builder, localAtSameFillUsd: local, diffBps: builder == null ? null : Math.round((Math.abs(builder - local) / local) * 1e6) / 100, instructions: r.body.instructions?.length ?? 0, signers: [...new Set((r.body.instructions ?? []).flatMap((ix) => ix.keys.filter((k) => k.isSigner).map((k) => (k.pubkey === agent ? "agent" : k.pubkey === t.owner ? "owner" : "other"))))] });
    await sleep(1100);
  }
}
// What the agent key paid for the first real order (it created isolated subaccount 1): fee + rent, from chain.
const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
const FIRST = "paFU4ikXRGnAiVZryNnNwWBget2uaZjm74dADSChoHs7TYVrc1UM4i3W7pwYApEocmuTHhGkFdCa2twWEFQGhKD";
const tx = await rpc.getTransaction(FIRST, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
const keys = tx.transaction.message.accountKeys.map(String);
const i = keys.indexOf(agent);
const first = { signature: FIRST, slot: Number(tx.slot), feePayer: keys[0] === agent ? "agent" : keys[0], feeLamports: Number(tx.meta.fee), agentPreLamports: Number(tx.meta.preBalances[i]), agentPostLamports: Number(tx.meta.postBalances[i]), agentPaidLamports: Number(tx.meta.preBalances[i]) - Number(tx.meta.postBalances[i]) };
const out = { probe: "builder liquidation estimate vs price cap; first Tier B order's cost to the agent key", at: new Date().toISOString(), note: "build only: nothing signed or sent. The account's isolated subaccount 1 exists since the first order, so the builder now returns an estimate; for that first order it returned none (evidence/receipts/summary.json, builderUsd null).", rows, firstOrder: first };
mkdirSync(join(HERE, "evidence", "phoenix-probes"), { recursive: true });
writeFileSync(join(HERE, "evidence", "phoenix-probes", "builder-liq-vs-fill.json"), JSON.stringify(out, null, 1) + "\n");
for (const r of rows) console.log(r.symbol, `+${r.capBpsOverMark} bps`, "builder", r.builderEstimateUsd, "local", r.localAtSameFillUsd, `${r.diffBps} bps`, r.signers.join(","));
console.log("first order: agent paid", first.agentPaidLamports, "lamports (fee", first.feeLamports, ")");
