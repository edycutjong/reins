#!/usr/bin/env node
// G6: the on-chain bound. Builds (never signs, never sends) Phoenix's DelegateTrader instruction that makes a separate
// agent key the trader account's `position_authority`. Per Phoenix docs (Accounts → "Authority and position authority"):
// a position authority can place/cancel orders and manage stops but cannot WithdrawFunds, DepositFunds or DelegateTrader,
// and each portfolio_index has its own collateral and risk. So an agent key delegated on a dedicated portfolio can lose at
// most that portfolio's collateral — enforced by the Phoenix program, not by Reins.
// Usage: node scripts/spike-delegate.mjs <owner-authority-pubkey>   (offline build; uses Phoenix REST for metadata only)
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixClient } from "@ellipsis-labs/rise";
import { generateKeyPairSigner } from "@solana/kit";

const authority = process.argv[2];
if (!authority) { console.error("usage: spike-delegate.mjs <owner-authority-pubkey>"); process.exit(2); }
const agent = (await generateKeyPairSigner()).address; // throwaway stand-in for the agent key; the secret is never saved
const client = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade", rpcUrl: "https://api.mainnet-beta.solana.com", ws: false, exchangeMetadata: { stream: false } });
const ROLE = ["readonly", "writable", "readonly-signer", "writable-signer"];
const rows = [];
for (const traderPdaIndex of [0, 1]) {
  const ix = await client.ixs.buildDelegateTrader({ traderWallet: authority, traderPdaIndex, traderSubaccountIndex: 0, newPositionAuthority: agent });
  const list = Array.isArray(ix) ? ix : [ix];
  rows.push({ traderPdaIndex, traderSubaccountIndex: 0, instructions: list.map((i) => ({ programAddress: i.programAddress, dataBytes: i.data?.length, accounts: i.accounts.map((a) => ({ address: a.address, role: ROLE[a.role] ?? a.role, is: a.address === authority ? "owner authority (signs)" : a.address === agent ? "new position authority (agent; does not sign)" : undefined })) })) });
}
const out = { probe: "delegate-trader-offline", at: new Date().toISOString(), signed: false, sent: false, ownerAuthority: authority, agentPositionAuthority: agent, rows,
  docs: ["https://docs.phoenix.trade/sdk/accounts#set-position-authority", "https://docs.phoenix.trade (Accounts: Authority and position authority; Portfolio index)"] };
mkdirSync(new URL("../evidence/phoenix-probes/", import.meta.url), { recursive: true });
writeFileSync(new URL("../evidence/phoenix-probes/delegate-trader-offline.json", import.meta.url), JSON.stringify(out, null, 1) + "\n");
for (const r of rows) console.log(`portfolio ${r.traderPdaIndex}: ${r.instructions.length} ix, program ${r.instructions[0].programAddress}, signer(s): ${r.instructions[0].accounts.filter((a) => a.role.endsWith("signer")).map((a) => a.address).join(",")}`);
client.dispose?.();
