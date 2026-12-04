#!/usr/bin/env node
// G1b/G5: what Phoenix's UNSIGNED builders say for a key with no Phoenix account, and how a new account gets in.
// Uses only the PUBLIC KEY of our own throwaway key (passed as an argument). Nothing is signed or sent; no funds.
// Usage: node scripts/spike-builders.mjs <our-own-pubkey>
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";

const KEY = process.argv[2];
if (!KEY) { console.error("usage: spike-builders.mjs <your-own-pubkey>"); process.exit(2); }
const OUT = new URL("../evidence/phoenix-probes/", import.meta.url);
mkdirSync(OUT, { recursive: true });
const px = createPhoenixRest({ retries: 0 });

const probes = [
  ["builder-isolated-market-order-enhanced-unregistered", () => px.buildIsolatedMarketOrderEnhanced({ authority: KEY, symbol: "SOL", side: "bid", quantity: 0.5, transferAmount: 5_000_000 })],
  ["builder-isolated-market-order-enhanced-unregistered-TSLA", () => px.buildIsolatedMarketOrderEnhanced({ authority: KEY, symbol: "TSLA", side: "bid", quantity: 0.1, transferAmount: 5_000_000 })],
  ["builder-position-conditional-unregistered", () => px.buildPositionConditionalOrder({ authority: KEY, traderPdaIndex: 0, traderSubaccountIndex: 1, symbol: "SOL", isIsolated: true, sizePercent: 100, lessTrigger: { side: "ask", triggerPrice: 40 } })],
  ["builder-register-ixs", () => px.buildRegisterIxs({ traderAuthority: KEY, txFeePayer: KEY })],
  ["invite-check-unregistered", () => px.inviteCheck(KEY)],
  ["trader-state-unregistered", () => px.traderState(KEY)],
];

for (const [name, run] of probes) {
  let row;
  try {
    const r = await run();
    const b = r.body;
    // Instruction payloads are long base58/base64 blobs; keep the program ids, account counts and data lengths.
    const slim = b?.instructions ? { ...b, instructions: b.instructions.map((ix) => ({ programId: ix.programId ?? ix.program_id, accounts: (ix.accounts ?? ix.keys ?? []).length, dataChars: String(ix.data ?? "").length })) } : b;
    row = { probe: name, outcome: "ok", method: r.method, url: r.url, status: r.status, fetchedAt: r.fetchedAt, body: slim };
  } catch (e) {
    row = { probe: name, outcome: "phoenix-refused", method: e.method, url: px.base + (e.path ?? ""), status: e.status ?? null, fetchedAt: new Date().toISOString(), error: e.body ?? e.message };
  }
  writeFileSync(new URL(`${name}.json`, OUT), JSON.stringify(row, null, 1) + "\n");
  console.log(`${row.outcome.padEnd(15)} ${String(row.status).padEnd(4)} ${name}: ${JSON.stringify(row.body ?? row.error).slice(0, 220)}`);
}
