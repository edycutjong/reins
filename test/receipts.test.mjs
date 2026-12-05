import { describe, it, expect } from "vitest";
import { verifyReceipts } from "../src/receipts.mjs";

const SIG = "5".repeat(87);
const rpcWith = (txs) => ({ getTransaction: (sig) => ({ send: async () => txs[sig] ?? null }) });
const row = (o) => ({ kind: "receipt", signature: SIG, slot: 10, txStatus: "confirmed", ...o });

describe("verify-receipts (RPC stubbed at the edge)", () => {
  it("passes a landed tx at the journaled slot", async () => {
    const r = await verifyReceipts([row({ n: 1 })], rpcWith({ [SIG]: { slot: 10n, meta: { err: null }, blockTime: 1n } }));
    expect(r).toMatchObject({ checked: 1, ok: 1 });
  });
  it("fails a missing tx, a slot mismatch, and a status mismatch", async () => {
    expect((await verifyReceipts([row({})], rpcWith({}))).results[0].why).toMatch(/not found/);
    expect((await verifyReceipts([row({})], rpcWith({ [SIG]: { slot: 11n, meta: { err: null } } }))).results[0].why).toMatch(/slot 11/);
    expect((await verifyReceipts([row({})], rpcWith({ [SIG]: { slot: 10n, meta: { err: { InstructionError: [0, "x"] } } } }))).results[0].why).toMatch(/chain says failed/);
  });
  it("ignores plans and would-place rows (nothing to verify) and malformed signatures", async () => {
    const r = await verifyReceipts([{ kind: "plan" }, { kind: "place", status: "would-place (no funded account)" }, row({ signature: "nope" })], rpcWith({}));
    expect(r.checked).toBe(0);
  });
});
