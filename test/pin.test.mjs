// F6: the owner-signed policy pin (src/pin.mjs). Chain reads use a fake RPC with the exact JSON shapes Solana returns
// (getSignaturesForAddress memo "[len] text"; getTransaction json message.header + accountKeys).
import { describe, it, expect } from "vitest";
import { parsePinMemo, pinMemo, readLatestPin, pinStatus, createPinCheck, REVOKE, memoInstruction, MEMO_PROGRAM } from "../src/pin.mjs";
import { makeReins } from "./helpers/reins.mjs";
import { hashText } from "../src/policy.mjs";

const OWNER = "BbAaWzdcy9G7zPGw6omQPgV3t132f89iRcN4HfqWgTgA";
const OTHER = "11111111111111111111111111111112";
const H = (c) => c.repeat(64);
const call = (v) => ({ send: async () => v });
// sigs: newest first, as Solana returns them; txSigners: signature -> signer list
const fakeRpc = (sigs, txSigners, { fail } = {}) => ({
  getSignaturesForAddress: () => ({ send: async () => { if (fail) throw new Error(fail); return sigs; } }),
  getTransaction: (sig) => call({ transaction: { message: { header: { numRequiredSignatures: txSigners[sig].length }, accountKeys: [...txSigners[sig], MEMO_PROGRAM] } } }),
});

describe("pin memo format", () => {
  it("pins a sha256 hex digest only", () => {
    expect(pinMemo(H("a"))).toBe(`reins-policy:v1:${H("a")}`);
    expect(() => pinMemo("not-a-hash")).toThrow(/sha256/);
  });
  it("parses Solana's '[len] text' memo field, the last reins memo wins, revoke included", () => {
    expect(parsePinMemo(`[81] reins-policy:v1:${H("b")}`)).toEqual({ revoked: false, hash: H("b") });
    expect(parsePinMemo(`[81] reins-policy:v1:${H("b")}; [22] ${REVOKE}`)).toEqual({ revoked: true, hash: null });
    expect(parsePinMemo("[5] hello")).toBeNull();
    expect(parsePinMemo(null)).toBeNull();
  });
  it("the memo instruction lists the owner as a signer (Memo v2 verifies it)", () => {
    const ix = memoInstruction({ address: OWNER }, pinMemo(H("c")));
    expect(String(ix.programAddress)).toBe(MEMO_PROGRAM);
    expect(ix.accounts[0].address).toBe(OWNER);
    expect(new TextDecoder().decode(ix.data)).toBe(`reins-policy:v1:${H("c")}`);
  });
});

describe("reading the owner's latest pin", () => {
  it("skips failed txs and memos the owner did not sign; returns the newest owner-signed pin", async () => {
    const rpc = fakeRpc([
      { signature: "s1", slot: 30, memo: `[81] reins-policy:v1:${H("e")}`, err: null }, // signed by someone else, mentions the owner
      { signature: "s2", slot: 20, memo: `[81] reins-policy:v1:${H("f")}`, err: { InstructionError: [0, "x"] } },
      { signature: "s3", slot: 10, memo: `[81] reins-policy:v1:${H("d")}`, err: null },
    ], { s1: [OTHER, OWNER].slice(0, 1), s3: [OWNER] });
    const p = await readLatestPin({ rpc, owner: OWNER });
    expect(p).toMatchObject({ hash: H("d"), signature: "s3", slot: 10, revoked: false });
  });
  it("a newer memo whose transaction cannot be read is never skipped (no fall-through to an older match)", async () => {
    const rpc = {
      getSignaturesForAddress: () => call([{ signature: "new", slot: 9, memo: `[22] ${REVOKE}`, err: null }, { signature: "old", slot: 1, memo: `[81] reins-policy:v1:${H("a")}`, err: null }]),
      getTransaction: (sig) => call(sig === "new" ? null : { transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [OWNER] } } }),
    };
    await expect(readLatestPin({ rpc, owner: OWNER })).rejects.toThrow(/cannot be verified/);
    expect((await createPinCheck({ owner: OWNER, network: "mainnet", rpc })(H("a"))).status).toBe("unreadable");
  });
  it("status: match / mismatch / revoked / none", () => {
    expect(pinStatus({ hash: H("a") }, H("a"))).toBe("match");
    expect(pinStatus({ hash: H("a") }, H("b"))).toBe("mismatch");
    expect(pinStatus({ revoked: true }, H("a"))).toBe("revoked");
    expect(pinStatus(null, H("a"))).toBe("none");
  });
  it("an RPC failure is 'unreadable', never a pass; reads are cached", async () => {
    let n = 0;
    const rpc = { getSignaturesForAddress: () => ({ send: async () => { n++; throw new Error("429"); } }) };
    const check = createPinCheck({ owner: OWNER, network: "devnet", rpc });
    expect((await check(H("a"))).status).toBe("unreadable");
    await check(H("a"));
    expect(n).toBe(1);
  });
});

describe("Tier B signs only under the policy the owner pinned", () => {
  const SOL = { symbol: "SOL", side: "long", notionalUsd: 30, leverage: 5 };
  const tb = () => ({ enabled: true, tier: "B", maxUsd: 40, owner: OWNER, pin: "on" });
  const run = async (pinned) => {
    let built = false;
    const ex = { build: async ({ a }) => { built = true; return { request: {}, instructions: [], estimatedLiquidationPriceUsd: a.liq.priceUsd }; }, send: async () => ({ signature: "5".repeat(87), slot: 1, txStatus: "confirmed", err: null }) };
    const { reins, policyPath } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: tb, executor: async () => ex,
      pinFor: () => createPinCheck({ owner: OWNER, network: "mainnet", rpc: fakeRpc(pinned ? [{ signature: "p1", slot: 1, memo: `[81] ${pinned}`, err: null }] : [], { p1: [OWNER] }) }) });
    const { readFileSync } = await import("node:fs");
    const local = hashText(readFileSync(policyPath, "utf8"));
    const p = await reins.plan(SOL);
    const r = await reins.place({ plan_id: p.plan_id });
    return { p, r, built, local };
  };
  it("mismatch → refused policyPinMismatch before anything is built; the plan carried the pin status", async () => {
    const { p, r, built } = await run(pinMemo(H("9")));
    expect(p.pin).toMatchObject({ status: "mismatch", owner: OWNER, network: "mainnet" });
    expect(r.violations.map((v) => v.rule)).toEqual(["policyPinMismatch"]);
    expect(built).toBe(false);
  });
  it("revoked and never-pinned refuse too", async () => {
    expect((await run(REVOKE)).r.violations[0]).toMatchObject({ rule: "policyPinMismatch", value: "revoked" });
    expect((await run(null)).r.violations[0]).toMatchObject({ rule: "policyPinMismatch", value: "none" });
  });
  it("an unreadable chain refuses too, before anything is built", async () => {
    let built = false;
    const ex = { build: async () => { built = true; return {}; }, send: async () => ({}) };
    const rpc = { getSignaturesForAddress: () => call([{ signature: "x", slot: 1, memo: `[22] ${REVOKE}`, err: null }]), getTransaction: () => call(null) };
    const { reins } = makeReins({ policy: { maxNotionalUsd: 40 }, tierB: tb, executor: async () => ex, pinFor: () => createPinCheck({ owner: OWNER, network: "mainnet", rpc }) });
    const p = await reins.plan(SOL);
    const r = await reins.place({ plan_id: p.plan_id });
    expect(r.violations[0]).toMatchObject({ rule: "policyPinMismatch", value: "unreadable" });
    expect(built).toBe(false);
  });
  it("match → the order goes on to Phoenix's builder", async () => {
    const { readFileSync } = await import("node:fs");
    // pin the exact file makeReins writes (its hash is computed the same way the policy store does)
    const probe = makeReins({ policy: { maxNotionalUsd: 40 } });
    const hash = hashText(readFileSync(probe.policyPath, "utf8"));
    const { r, built } = await run(pinMemo(hash));
    expect(built).toBe(true);
    expect(r.violations?.map((v) => v.rule) ?? []).not.toContain("policyPinMismatch");
  });
});
