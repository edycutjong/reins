// Owner-signed policy pin: the owner's wallet writes `reins-policy:v1:<sha256 of the policy file>` in a Memo transaction.
// Reins reads the owner's latest pin from chain and compares it with the local policy file:
//   match     — the file the agent is held to is the one the owner signed for
//   mismatch  — the file changed since the owner's last pin (or the owner pinned another file)
//   revoked   — the owner's latest pin is `reins-policy:v1:revoke`: no mainnet signing at all
//   none      — the owner never pinned
// This is ATTESTATION + REVOCATION, not enforcement: Phoenix does not read the memo. What it buys: an agent with a shell
// that rewrites the policy cannot also produce the owner's signature, so Reins (Tier B) refuses to sign, and the owner
// can stop every Reins signer from any device by sending one memo. Every plan carries the pin status.
import {
  AccountRole, address, appendTransactionMessageInstructions, createSolanaRpc, createTransactionMessage,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
} from "@solana/kit";

export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"; // SPL Memo v2: verifies listed signers
export const PIN_PREFIX = "reins-policy:v1:";
export const REVOKE = `${PIN_PREFIX}revoke`;
export const NETWORKS = {
  devnet: { rpc: "https://api.devnet.solana.com", explorer: (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet` },
  mainnet: { rpc: "https://api.mainnet-beta.solana.com", explorer: (sig) => `https://solscan.io/tx/${sig}` },
  local: { rpc: "http://127.0.0.1:8899", explorer: (sig) => `local solana-test-validator (no public explorer): ${sig}` },
};
export const pinMemo = (hash) => {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`a policy pin is a sha256 hex digest; got "${String(hash).slice(0, 20)}"`);
  return `${PIN_PREFIX}${hash}`;
};

// getSignaturesForAddress returns memos as "[len] text" (several joined by "; "). The LAST reins memo in a tx wins.
export const parsePinMemo = (memo) => {
  if (!memo) return null;
  const hits = [...String(memo).matchAll(/reins-policy:v1:(revoke|[0-9a-f]{64})/g)].map((m) => m[1]);
  if (!hits.length) return null;
  const last = hits[hits.length - 1];
  return last === "revoke" ? { revoked: true, hash: null } : { revoked: false, hash: last };
};

export const memoInstruction = (signer, text) => ({
  programAddress: address(MEMO_PROGRAM),
  accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER, signer }],
  data: new TextEncoder().encode(text),
});

// Send one memo signed (and paid) by the owner. Returns the confirmed signature + slot, re-read from chain.
export const sendPin = async ({ rpc, signer, text, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 45_000 }) => {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions([memoInstruction(signer, text)], m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  const signature = getSignatureFromTransaction(tx);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const s = value[0];
    if (s?.err) return { signature, slot: Number(s.slot), status: "failed", err: s.err };
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { signature, slot: Number(s.slot), status: "confirmed", err: null };
    await sleep(1000);
  }
  return { signature, slot: null, status: "unconfirmed", err: null };
};

// The owner's latest successful reins memo that the OWNER signed (a memo merely mentioning the owner does not count).
export const readLatestPin = async ({ rpc, owner, limit = 100 }) => {
  const sigs = await rpc.getSignaturesForAddress(address(owner), { limit, commitment: "confirmed" }).send();
  for (const s of sigs) {
    if (s.err) continue;
    const m = parsePinMemo(s.memo);
    if (!m) continue;
    const tx = await rpc.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
    // A memo we cannot read back must not be skipped: skipping it could fall through to an OLDER pin and miss a
    // newer revoke. No transaction → throw → status "unreadable" → no mainnet signing.
    if (!tx?.transaction?.message) throw new Error(`getTransaction returned nothing for ${s.signature}; the owner's latest pin cannot be verified`);
    const msg = tx.transaction.message;
    const signers = (msg?.accountKeys ?? []).slice(0, msg?.header?.numRequiredSignatures ?? 0).map(String);
    if (!signers.includes(String(owner))) continue;
    return { ...m, signature: String(s.signature), slot: Number(s.slot), blockTime: s.blockTime == null ? null : Number(s.blockTime) };
  }
  return null;
};

export const pinStatus = (latest, localHash) => {
  if (!latest) return "none";
  if (latest.revoked) return "revoked";
  return latest.hash === localHash ? "match" : "mismatch";
};

// A cached checker: one chain read per `cacheMs` (plans are frequent; pins are rare). Errors are a status, not a pass.
export const createPinCheck = ({ owner, network = "devnet", rpcUrl, rpc = createSolanaRpc(rpcUrl ?? NETWORKS[network].rpc), cacheMs = 30_000, now = () => Date.now() }) => {
  let cache = null;
  return async (localHash) => {
    if (!cache || now() - cache.at > cacheMs) {
      try {
        cache = { at: now(), latest: await readLatestPin({ rpc, owner }), error: null };
      } catch (e) {
        cache = { at: now(), latest: null, error: e.message };
      }
    }
    const { latest, error } = cache;
    const status = error ? "unreadable" : pinStatus(latest, localHash);
    return {
      status, owner: String(owner), network, localSha256: localHash,
      pinnedSha256: latest?.hash ?? null, signature: latest?.signature ?? null,
      explorer: latest?.signature ? NETWORKS[network].explorer(latest.signature) : null,
      ...(error ? { error } : {}),
      note: "attestation, not enforcement: Phoenix does not read this memo; Reins refuses mainnet signing unless status is match",
    };
  };
};
