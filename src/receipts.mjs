// Re-read every signature DEMO.md links, straight from Solana (getTransaction). A receipt passes only if the
// transaction exists, landed at the slot the journal recorded, and its success/failure matches the journal.
import { linkedSignatures } from "./demo.mjs";

export const verifyReceipts = async (rows, rpc) => {
  const sigs = linkedSignatures(rows);
  const results = [];
  for (const s of sigs) {
    try {
      const tx = await rpc.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
      if (!tx) { results.push({ ...s, ok: false, why: "not found on chain" }); continue; }
      const slot = Number(tx.slot);
      const failed = Boolean(tx.meta?.err);
      const why = [s.slot != null && slot !== Number(s.slot) ? `slot ${slot} ≠ journal ${s.slot}` : null, failed !== (s.txStatus === "failed") ? `chain says ${failed ? "failed" : "success"}, journal says ${s.txStatus}` : null].filter(Boolean);
      results.push({ ...s, ok: why.length === 0, chainSlot: slot, chainErr: tx.meta?.err ?? null, blockTime: tx.blockTime != null ? Number(tx.blockTime) : null, why: why.join("; ") || null });
    } catch (e) {
      results.push({ ...s, ok: false, why: `RPC error: ${e.message}` });
    }
  }
  return { checked: results.length, ok: results.filter((r) => r.ok).length, results };
};
