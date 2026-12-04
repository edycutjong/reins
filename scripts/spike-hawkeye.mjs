#!/usr/bin/env node
// G3: Hawkeye (Phoenix's read-only on-chain simulation program) called live through the Rise SDK on Solana mainnet.
// viewBbo needs no trader; viewLiquidationPrice needs an EXISTING trader account — probed with our own unregistered
// key to record the exact failure. No transaction is ever sent (simulateTransaction only). RPC from SOLANA_RPC_URL
// (never printed), else the public mainnet endpoint.
// Usage: node scripts/spike-hawkeye.mjs <our-own-pubkey>
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixClient } from "@ellipsis-labs/rise";

const KEY = process.argv[2];
const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const rpcLabel = process.env.SOLANA_RPC_URL ? "private mainnet RPC (SOLANA_RPC_URL, redacted)" : rpcUrl;
const OUT = new URL("../evidence/phoenix-probes/", import.meta.url);
mkdirSync(OUT, { recursive: true });
const client = createPhoenixClient({ rpcUrl, ws: false });
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const save = (name, row) => { writeFileSync(new URL(`${name}.json`, OUT), JSON.stringify({ probe: name, rpc: rpcLabel, at: new Date().toISOString(), ...row }, big, 1) + "\n"); console.log(name, JSON.stringify(row, big).slice(0, 300)); };

const probes = [
  ["hawkeye-view-bbo-SOL", () => client.rpc.hawkeye.viewBbo({ symbol: "SOL" })],
  ["hawkeye-view-bbo-TSLA", () => client.rpc.hawkeye.viewBbo({ symbol: "TSLA" })],
  ...(KEY ? [["hawkeye-view-liquidation-price-unregistered", () => client.rpc.hawkeye.viewLiquidationPrice({ authority: KEY, traderPdaIndex: 0, traderSubaccountIndex: 0, symbol: "SOL" })]] : []),
];
for (const [name, run] of probes) {
  try {
    const r = await run();
    save(name, { outcome: r?.err ? "simulation-error" : "ok", err: r?.err ?? null, decoded: r?.returnData?.decoded ? { ...r.returnData.decoded, magic: undefined } : null, logsTail: (r?.logs ?? []).slice(-4) });
  } catch (e) {
    save(name, { outcome: "threw", error: String(e?.message ?? e).slice(0, 600) });
  }
}
client.dispose?.();
process.exit(0);
