// Tier B signing path, unit-tested with a key generated in the test, Phoenix and Solana RPC stubbed at the
// edge only. Proves: Phoenix's instruction JSON becomes a v0 tx, signed by our key, verifiable with its public key.
import { describe, it, expect, beforeAll } from "vitest";
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, verifySignature, getBase58Encoder } from "@solana/kit";
import { toKitInstruction, buildOrderRequest, createExecutor, QUOTE_LOTS_PER_USD } from "../src/phoenix/tx.mjs";
import { assess } from "../src/phoenix/facts.mjs";
import { factsOf, pagePolicy } from "./helpers/facts.mjs";

const PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"; // Phoenix program id from a captured builder response
let signer;
beforeAll(async () => { signer = await generateKeyPairSigner(); });

describe("Phoenix instruction → kit", () => {
  it("maps roles and attaches our signer; data byte array kept", () => {
    const ix = toKitInstruction({ programId: PROGRAM, keys: [{ pubkey: signer.address, isSigner: true, isWritable: true }, { pubkey: PROGRAM, isSigner: false, isWritable: false }], data: [1, 2, 3] }, signer);
    expect(ix.accounts[0]).toMatchObject({ address: signer.address, role: 3 });
    expect(ix.accounts[0].signer).toBe(signer);
    expect(ix.accounts[1].role).toBe(0);
    expect([...ix.data]).toEqual([1, 2, 3]);
  });
  it("refuses an instruction for a program that is not Phoenix's (e.g. a System transfer)", () => {
    expect(() => toKitInstruction({ programId: "11111111111111111111111111111111", keys: [{ pubkey: signer.address, isSigner: true, isWritable: true }], data: [2, 0, 0, 0] }, signer)).toThrow(/not a Phoenix program/);
  });
  it("refuses an instruction that wants a signer Reins does not hold", () => {
    expect(() => toKitInstruction({ programId: PROGRAM, keys: [{ pubkey: PROGRAM, isSigner: true, isWritable: false }], data: [] }, signer)).toThrow(/wants signer/);
  });
});

describe("order request", () => {
  it("isolated market order: lots, margin in quote lots, side, slippage cap for buys, cross flag from Phoenix", async () => {
    const f = await factsOf("SOL");
    const order = { symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 };
    const a = assess(f, order);
    const body = buildOrderRequest({ facts: f, order, a, policy: pagePolicy(), authority: "OWNER", positionAuthority: signer.address });
    expect(body).toMatchObject({ authority: "OWNER", positionAuthority: signer.address, symbol: "SOL", side: "bid", numBaseLots: a.sizeBaseLots, transferAmount: 6 * QUOTE_LOTS_PER_USD, allowCrossAndIsolatedForAsset: true });
    expect(body.maxPriceInTicks).toBeGreaterThan(0);
    expect(buildOrderRequest({ facts: f, order: { ...order, side: "short" }, a, policy: pagePolicy(), authority: "X" }).side).toBe("ask");
  });
});

describe("executor (stubbed Phoenix + RPC)", () => {
  it("builds, signs with the position-authority key, sends, confirms and re-reads the tx", async () => {
    const f = await factsOf("SOL");
    const order = { symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 };
    const a = assess(f, order);
    let wire = null;
    const px = { buildIsolatedMarketOrderEnhanced: async (req) => ({ fetchedAt: "t", body: { estimatedLiquidationPriceUsd: 47.1, instructions: [{ programId: PROGRAM, keys: [{ pubkey: signer.address, isSigner: true, isWritable: true }, { pubkey: PROGRAM, isSigner: false, isWritable: false }], data: [9, 9] }], req } }) };
    const rpc = {
      getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }) }),
      sendTransaction: (w) => ({ send: async () => { wire = w; return "sig"; } }),
      getSignatureStatuses: () => ({ send: async () => ({ value: [{ confirmationStatus: "confirmed", slot: 77n, err: null }] }) }),
      getTransaction: () => ({ send: async () => ({ slot: 77n, meta: { err: null } }) }),
    };
    const ex = createExecutor({ px, rpc, signer, owner: "OwnerWa11et11111111111111111111111111111111", sleep: async () => {} });
    const built = await ex.build({ facts: f, order, a, policy: pagePolicy() });
    expect(built.request.positionAuthority).toBe(signer.address);
    expect(built.estimatedLiquidationPriceUsd).toBe(47.1);
    const r = await ex.send(built.instructions);
    expect(r).toMatchObject({ slot: 77, txStatus: "confirmed", err: null });
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    const sig = tx.signatures[signer.address];
    expect(await verifySignature(signer.keyPair.publicKey, sig, tx.messageBytes)).toBe(true);
    expect(getBase58Encoder().encode(r.signature)).toEqual(sig);
  });
});
