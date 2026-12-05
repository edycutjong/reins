// `reins delegate`: the on-chain bound (G6). The OWNER wallet makes the agent key its Phoenix position_authority for
// one portfolio (traderPdaIndex) with Rise `buildDelegateTrader`. A position authority can trade but cannot withdraw,
// deposit or re-delegate (Phoenix docs, Accounts → position authority), so the agent key's worst case is bounded on
// chain, not only in this process. Reins builds the instruction; only the HUMAN signs it with the owner key.
import { createPhoenixClient } from "@ellipsis-labs/rise";

const ROLE = ["readonly", "writable", "readonly-signer", "writable-signer"];

export const buildDelegate = async ({ owner, agent, pdaIndex = 0, apiUrl = process.env.PHOENIX_API ?? "https://perp-api.phoenix.trade", rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com" }) => {
  const client = createPhoenixClient({ apiUrl, rpcUrl, ws: false, exchangeMetadata: { stream: false } });
  try {
    const ix = await client.ixs.buildDelegateTrader({ traderWallet: owner, traderPdaIndex: pdaIndex, traderSubaccountIndex: 0, newPositionAuthority: agent });
    const list = Array.isArray(ix) ? ix : [ix];
    return {
      owner, agent, traderPdaIndex: pdaIndex,
      instructions: list,
      view: list.map((i) => ({ programAddress: i.programAddress, dataBase64: Buffer.from(i.data).toString("base64"), accounts: i.accounts.map((a) => ({ address: a.address, role: ROLE[a.role] ?? a.role })) })),
      signers: [...new Set(list.flatMap((i) => i.accounts.filter((a) => a.role >= 2).map((a) => a.address)))],
    };
  } finally {
    client.dispose?.();
  }
};
