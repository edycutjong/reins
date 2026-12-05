#!/usr/bin/env node
// The withdraw bound, measured instead of quoted. Builds Phoenix's WithdrawFunds for the owner's trader account with Rise
// `buildWithdrawFunds`, then asks Solana mainnet to SIMULATE it twice (simulateTransaction, sigVerify:false,
// replaceRecentBlockhash:true): A = signed by the owner authority (control), B = the identical instruction with the
// agent key (the position authority) in the authority/signer slot, C = agent key signs AND the destination is the agent's
// own token account (the theft case). Each run first creates the destination PhUSD token account idempotently, as
// Phoenix's own app does, so the control can succeed. Nothing is signed with a private key, nothing is
// sent, no funds move. Usage: node scripts/simulate-withdraw.mjs <owner> <agent> [amountUsdcUnits=1000000]
import { mkdirSync, writeFileSync } from "node:fs";
import { createPhoenixClient } from "@ellipsis-labs/rise";
import { address, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, compileTransaction, getBase64EncodedWireTransaction, pipe, AccountRole,
  getProgramDerivedAddress, getAddressEncoder } from "@solana/kit";
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), SYSTEM = address("11111111111111111111111111111111");
const ataOf = async (wallet, mint) => (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [getAddressEncoder().encode(address(wallet)), getAddressEncoder().encode(TOKEN), getAddressEncoder().encode(address(mint))] }))[0];
const createAtaIdem = (payer, ata, wallet, mint) => ({ programAddress: ATA_PROGRAM, data: new Uint8Array([1]), accounts: [
  { address: address(payer), role: AccountRole.WRITABLE_SIGNER }, { address: ata, role: AccountRole.WRITABLE }, { address: address(wallet), role: AccountRole.READONLY },
  { address: address(mint), role: AccountRole.READONLY }, { address: SYSTEM, role: AccountRole.READONLY }, { address: TOKEN, role: AccountRole.READONLY }] });

const [owner, agent, amt = "1000000"] = process.argv.slice(2);
if (!owner || !agent) { console.error("usage: simulate-withdraw.mjs <owner> <agent> [amount]"); process.exit(2); }
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const client = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade", rpcUrl: RPC, ws: false, exchangeMetadata: { stream: false } });
const rpc = async (method, params) => (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json());
const ROLE = ["readonly", "writable", "readonly-signer", "writable-signer"];
try {
  const built = await client.ixs.buildWithdrawFunds({ authority: owner, amount: BigInt(amt) });
  const ixs = Array.isArray(built) ? built : [built];
  const { result: { value: { blockhash } } } = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const swap = (ix, from, to) => ({ ...ix, accounts: ix.accounts.map((a) => (a.address === from ? { ...a, address: address(to) } : a)) });
  const sim = async (label, signer, list) => {
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(address(signer), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: 0n }, m), (m) => appendTransactionMessageInstructions(list, m));
    const wire = getBase64EncodedWireTransaction(compileTransaction(msg));
    const r = await rpc("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }]);
    const v = r.result?.value ?? {};
    return { label, signer, slot: r.result?.context?.slot, err: v.err ?? null, rpcError: r.error ?? null, unitsConsumed: v.unitsConsumed, logs: v.logs ?? [],
      accounts: list.map((i) => ({ programAddress: i.programAddress, accounts: i.accounts.map((a) => ({ address: a.address, role: ROLE[a.role] ?? a.role })) })) };
  };
  const w = ixs.find((i) => i.accounts.some((a) => a.address === owner));
  // the destination is the one Token-program account in the instruction that is an ATA of the owner for the vault's mint
  const tokenInfo = async (a) => (await rpc("getAccountInfo", [a, { encoding: "jsonParsed" }])).result?.value;
  let mint = null, dest = null;
  for (const a of w.accounts) { const v = await tokenInfo(a.address); if (v?.owner === TOKEN && v.data?.parsed?.info?.mint) { mint = v.data.parsed.info.mint; break; } }
  for (const a of w.accounts) if (a.address === (await ataOf(owner, mint))) dest = a.address;
  if (!mint || !dest) throw new Error("could not identify the vault mint / owner destination account");
  const agentDest = await ataOf(agent, mint);
  const A = await sim("A: owner authority signs (control)", owner, [createAtaIdem(owner, dest, owner, mint), ...ixs]);
  const B = await sim("B: agent key (position authority) signs in the authority slot", agent, [createAtaIdem(agent, dest, owner, mint), ...ixs.map((i) => swap(i, owner, agent))]);
  const C = await sim("C: agent key signs, destination = the agent's own token account", agent, [createAtaIdem(agent, agentDest, agent, mint), ...ixs.map((i) => swap(swap(i, owner, agent), dest, agentDest))]);
  const out = { probe: "withdraw-simulation", at: new Date().toISOString(), rpc: RPC.replace(/\?.*$/, ""), method: "simulateTransaction (sigVerify:false, replaceRecentBlockhash:true)",
    signed: false, sent: false, owner, agent, mint, ownerDestination: dest, agentDestination: agentDest, amountUnits: amt, runs: [A, B, C] };
  mkdirSync(new URL("../evidence/phoenix-probes/", import.meta.url), { recursive: true });
  writeFileSync(new URL("../evidence/phoenix-probes/withdraw-simulation.json", import.meta.url), JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 1) + "\n");
  for (const r of [A, B, C]) console.log(`${r.label}\n  slot ${r.slot} · err ${JSON.stringify(r.err)} · ${r.unitsConsumed} CU\n  ${r.logs.filter((l) => /rror|failed|success|Program log/.test(l)).slice(-6).join("\n  ")}`);
} finally { client.dispose?.(); }
