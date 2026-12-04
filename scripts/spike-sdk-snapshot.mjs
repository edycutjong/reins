#!/usr/bin/env node
// PHOENIX_FEEDBACK row 2: the same tier field through the Rise SDK exchange snapshot vs the REST market body.
// Keyless, read-only. Writes evidence/phoenix-probes/sdk-snapshot-vs-rest-SOL.json.
import { writeFileSync } from "node:fs";
import { createPhoenixClient } from "@ellipsis-labs/rise";
import { createPhoenixRest } from "../src/phoenix/rest.mjs";

const symbol = process.argv[2] ?? "SOL";
const c = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade", rpcUrl: "https://api.mainnet-beta.solana.com", ws: false, exchangeMetadata: { stream: false } });
await c.exchange.ready();
const snap = c.exchange.market(symbol).leverageTiers[0];
const rest = await createPhoenixRest().market(symbol);
const out = {
  probe: `sdk-snapshot-vs-rest-${symbol}`, at: new Date().toISOString(), sdk: "@ellipsis-labs/rise 0.13.0 client.exchange.market(symbol).leverageTiers[0]",
  sdkSnapshotTier0: JSON.parse(JSON.stringify(snap, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
  restTier0: rest.body.leverageTiers[0], restUrl: rest.url, restFetchedAt: rest.fetchedAt,
};
writeFileSync(new URL(`../evidence/phoenix-probes/sdk-snapshot-vs-rest-${symbol}.json`, import.meta.url), JSON.stringify(out, null, 1) + "\n");
console.log(JSON.stringify({ sdk: out.sdkSnapshotTier0, rest: out.restTier0 }));
c.dispose?.();
process.exit(0);
