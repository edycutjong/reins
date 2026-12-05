// Tier B execution: Phoenix REST builds the UNSIGNED isolated market order (+ its own liquidation estimate),
// Reins signs locally with the position-authority key, sends, waits for confirmation and re-reads the
// transaction with getTransaction. Only called after a cleared plan passed its live re-check.
import {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc,
  createTransactionMessage, getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { priceUsdToTicksWithMarketParams, PHOENIX_PROGRAM_ADDRESS, EMBER_PROGRAM_ADDRESS, FLICKER_PROGRAM_ADDRESS, HAWKEYE_PROGRAM_ADDRESS, FLAME_PROGRAM_ADDRESS } from "@ellipsis-labs/rise";

// Top-level programs a Phoenix order transaction may call (Rise SDK constants + Compute Budget). Anything else —
// System transfers, SPL Token moves, an unknown program — is refused before signing: the builder is trusted for
// Phoenix instructions only. Widen this list only with a captured builder response showing the need.
export const ALLOWED_PROGRAMS = new Set([PHOENIX_PROGRAM_ADDRESS, EMBER_PROGRAM_ADDRESS, FLICKER_PROGRAM_ADDRESS, HAWKEYE_PROGRAM_ADDRESS, FLAME_PROGRAM_ADDRESS, "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W", "ComputeBudget111111111111111111111111111111"].map(String));

export const QUOTE_LOTS_PER_USD = 1_000_000; // USDC, 6 decimals (docs: transferAmount 100_000_000 = $100)

// Phoenix REST instruction JSON -> @solana/kit instruction. Accounts that must sign get our signer attached;
// an instruction that wants any OTHER signer is refused (Reins never signs for an authority it does not hold).
export const toKitInstruction = (ix, signer, allowed = ALLOWED_PROGRAMS) => {
  if (allowed && !allowed.has(ix.programId)) throw Object.assign(new Error(`builder returned an instruction for program ${ix.programId}, which is not a Phoenix program; Reins does not sign it`), { reinsUser: true, rule: "foreignProgram" });
  return toKit(ix, signer);
};
const toKit = (ix, signer) => ({
  programAddress: address(ix.programId),
  accounts: ix.keys.map((k) => {
    if (k.isSigner && k.pubkey !== signer.address) throw Object.assign(new Error(`Phoenix instruction wants signer ${k.pubkey}, Reins holds ${signer.address}`), { reinsUser: true, rule: "foreignSigner" });
    const role = k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
    return k.isSigner ? { address: address(k.pubkey), role, signer } : { address: address(k.pubkey), role };
  }),
  data: Uint8Array.from(Array.isArray(ix.data) ? ix.data : Buffer.from(ix.data, "base64")),
});

// Request body for POST /v1/ix/place-isolated-market-order-enhanced. The slippage bound rides in maxPriceInTicks
// for buys (the request schema has no min-price field; documented in docs/PHOENIX_FEEDBACK.md).
// feePayer = the key Reins signs with: without it Phoenix makes the OWNER the payer of the isolated subaccount's
// registration (measured 2026-12-05: the builder then asks for the owner's signature, which Reins never holds).
export const buildOrderRequest = ({ facts, order, a, policy, authority, positionAuthority = null, pdaIndex = 0, feePayer = null }) => {
  const body = {
    authority,
    symbol: facts.symbol,
    side: order.side === "long" ? "bid" : "ask",
    numBaseLots: a.sizeBaseLots,
    transferAmount: Math.round(a.marginUsd * QUOTE_LOTS_PER_USD),
    allowCrossAndIsolatedForAsset: !facts.isolatedOnly,
    pdaIndex,
  };
  if (positionAuthority) body.positionAuthority = positionAuthority;
  if (feePayer) body.feePayer = feePayer;
  if (order.side === "long") {
    const limit = facts.markPriceUsd * (1 + policy.maxSlippageBps / 1e4);
    body.maxPriceInTicks = Number(priceUsdToTicksWithMarketParams(limit, { tickSize: facts.restMarket.tickSize, baseLotsDecimals: facts.baseLotsDecimals }));
  }
  return body;
};

// Reduce-only market close of one isolated position (same Phoenix route, isReduceOnly). The price bound for the close
// of a long rides in minQuoteLotsToFill (proceeds floor, USDC quote lots); for a short, in maxPriceInTicks.
export const buildCloseRequest = ({ facts, lots, boundBps, authority, positionAuthority = null, pdaIndex = 0, feePayer = null }) => {
  const size = Math.abs(lots);
  const body = { authority, symbol: facts.symbol, side: lots > 0 ? "ask" : "bid", numBaseLots: size, isReduceOnly: true, allowCrossAndIsolatedForAsset: !facts.isolatedOnly, pdaIndex };
  if (positionAuthority) body.positionAuthority = positionAuthority;
  if (feePayer) body.feePayer = feePayer;
  const units = size / 10 ** facts.baseLotsDecimals;
  if (lots > 0) body.minQuoteLotsToFill = Math.floor(units * facts.markPriceUsd * (1 - boundBps / 1e4) * QUOTE_LOTS_PER_USD);
  else body.maxPriceInTicks = Number(priceUsdToTicksWithMarketParams(facts.markPriceUsd * (1 + boundBps / 1e4), { tickSize: facts.restMarket.tickSize, baseLotsDecimals: facts.baseLotsDecimals }));
  return body;
};

export const loadSigner = async (keyPath) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(keyPath, "utf8"))));

// deps: px (Phoenix REST), rpc (kit RPC), signer (kit KeyPairSigner), owner (owner wallet when the signer is a
// delegated position authority), pdaIndex, sleep, confirmTimeoutMs.
export const createExecutor = ({ px, rpc, signer, owner = null, pdaIndex = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), confirmTimeoutMs = 45_000 }) => {
  const authority = owner ?? signer.address;
  const positionAuthority = owner ? signer.address : null;
  return {
    address: signer.address,
    // Phoenix's own estimate for the exact order (Tier B liquidation source) + the unsigned instructions.
    build: async ({ facts, order, a, policy }) => {
      const req = buildOrderRequest({ facts, order, a, policy, authority, positionAuthority, pdaIndex, feePayer: signer.address });
      const r = await px.buildIsolatedMarketOrderEnhanced(req);
      const instructions = r.body.instructions ?? [];
      for (const ix of instructions) toKitInstruction(ix, signer); // validate programs + signers BEFORE anything is journaled as sendable
      return { request: req, instructions, programs: [...new Set(instructions.map((i) => i.programId))], estimatedLiquidationPriceUsd: r.body.estimatedLiquidationPriceUsd ?? null, fetchedAt: r.fetchedAt };
    },
    // Reduce-only close of the position this account holds in facts.symbol (lots signed: > 0 long).
    buildClose: async ({ facts, lots, boundBps }) => {
      const req = buildCloseRequest({ facts, lots, boundBps, authority, positionAuthority, pdaIndex, feePayer: signer.address });
      const r = await px.buildIsolatedMarketOrderEnhanced(req);
      const instructions = r.body.instructions ?? [];
      for (const ix of instructions) toKitInstruction(ix, signer);
      return { request: req, instructions, programs: [...new Set(instructions.map((i) => i.programId))], fetchedAt: r.fetchedAt };
    },
    authority,
    pdaIndex,
    send: async (instructions) => {
      const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      const msg = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions(instructions.map((ix) => toKitInstruction(ix, signer)), m),
      );
      const tx = await signTransactionMessageWithSigners(msg);
      const signature = getSignatureFromTransaction(tx);
      const wire = getBase64EncodedWireTransaction(tx);
      try {
        await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed", skipPreflight: false }).send();
      } catch (e) {
        throw Object.assign(e, { signature, submitted: false }); // preflight / RPC refused: nothing landed
      }
      // Confirm, then re-read the landed transaction (slot + program error) — the receipt is the chain's, not ours.
      try {
        const until = Date.now() + confirmTimeoutMs;
        let status = null;
        while (Date.now() < until) {
          const { value } = await rpc.getSignatureStatuses([signature]).send();
          status = value[0];
          if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) break;
          await sleep(1000);
        }
        if (!status) return { signature, slot: null, txStatus: "unconfirmed", err: null };
        const got = await rpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
        return { signature, slot: got?.slot != null ? Number(got.slot) : Number(status.slot), txStatus: got?.meta?.err || status.err ? "failed" : "confirmed", err: got?.meta?.err ?? status.err ?? null };
      } catch (e) {
        throw Object.assign(e, { signature, submitted: true }); // submitted; the order may have landed
      }
    },
  };
};

export const createRpc = (url) => createSolanaRpc(url);
