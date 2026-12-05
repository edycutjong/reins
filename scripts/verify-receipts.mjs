// node scripts/verify-receipts.mjs [journal.jsonl]  → re-reads every linked signature from Solana mainnet.
// Exit 0 only when every signature is found and matches its journal row. RPC: $SOLANA_RPC_URL or public mainnet.
import { createSolanaRpc } from "@solana/kit";
import { createJournal } from "../src/journal.mjs";
import { verifyReceipts } from "../src/receipts.mjs";

const rows = createJournal(process.argv[2]).read();
const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
const r = await verifyReceipts(rows, rpc);
for (const x of r.results) console.log(`${x.ok ? "ok  " : "FAIL"} ${x.signature} slot ${x.chainSlot ?? "–"}${x.why ? `  ← ${x.why}` : ""}`);
console.log(r.checked === 0 ? "0 signatures to verify (no Tier B receipts in this journal)" : `${r.ok}/${r.checked} receipts verified on chain`);
process.exitCode = r.ok === r.checked ? 0 : 1;
