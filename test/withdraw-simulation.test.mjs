import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";

// Pins the recorded mainnet simulation (scripts/simulate-withdraw.mjs): owner-signed WithdrawFunds succeeds,
// the same instruction with the agent key (position authority) as signer is refused by Phoenix's program.
const ev = JSON.parse(readFileSync(new URL("../evidence/phoenix-probes/withdraw-simulation.json", import.meta.url), "utf8"));
describe("withdraw simulation evidence", () => {
  it("was simulated, never signed or sent", () => { expect(ev.signed).toBe(false); expect(ev.sent).toBe(false); });
  it("control: the owner's WithdrawFunds succeeds", () => {
    const [a] = ev.runs; expect(a.signer).toBe(ev.owner); expect(a.err).toBeNull();
    expect(a.logs.some((l) => l.includes("Withdraw request processed successfully"))).toBe(true);
  });
  it("the agent key is refused with IncorrectAuthority, to the owner's account and to its own", () => {
    for (const r of ev.runs.slice(1)) { expect(r.signer).toBe(ev.agent); expect(r.err).toEqual({ InstructionError: [1, "IncorrectAuthority"] }); }
    expect(ev.runs).toHaveLength(3);
  });
});
