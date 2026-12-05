import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tierBStatus, budgetViolation } from "../src/tierb.mjs";
import { createJournal, memoryJournal } from "../src/journal.mjs";
import { renderDemo, linkedSignatures } from "../src/demo.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "reins-tb-"));

describe("Tier B marker (human-only files)", () => {
  it("missing either file → Tier A with the reason; key contents never read", () => {
    const d = tmp();
    expect(tierBStatus(d)).toMatchObject({ enabled: false, tier: "A" });
    writeFileSync(join(d, "TIER_B_OK"), "40");
    expect(tierBStatus(d).reason).toMatch(/phoenix-mainnet\.json \(missing\)/);
  });
  it("both files → Tier B with the budget (plain number or JSON with owner)", () => {
    const d = tmp();
    writeFileSync(join(d, "phoenix-mainnet.json"), "[0]");
    writeFileSync(join(d, "TIER_B_OK"), "40\n");
    expect(tierBStatus(d)).toMatchObject({ enabled: true, tier: "B", maxUsd: 40, owner: null });
    writeFileSync(join(d, "TIER_B_OK"), JSON.stringify({ maxUsd: 25, owner: "Owner111", pdaIndex: 1 }));
    expect(tierBStatus(d)).toMatchObject({ enabled: true, maxUsd: 25, owner: "Owner111", pdaIndex: 1 });
    writeFileSync(join(d, "TIER_B_OK"), "yes");
    expect(tierBStatus(d).enabled).toBe(false);
  });
  it("policy cap above the human's budget is a violation; at the budget it is not", () => {
    expect(budgetViolation({ enabled: true, maxUsd: 40 }, { maxNotionalUsd: 41 })).toMatchObject({ rule: "tierBBudget" });
    expect(budgetViolation({ enabled: true, maxUsd: 40 }, { maxNotionalUsd: 40 })).toBeNull();
    expect(budgetViolation({ enabled: false }, { maxNotionalUsd: 1e9 })).toBeNull();
  });
});

describe("journal", () => {
  it("append-only JSONL with sequence numbers; survives a restart; daily cap counts only sends today (UTC)", () => {
    const p = join(tmp(), "j.jsonl");
    const t = { now: new Date("2026-12-05T10:00:00Z") };
    const j = createJournal(p, { now: () => t.now });
    j.append({ kind: "plan" });
    j.append({ kind: "place", sent: false });
    j.append({ kind: "place", sent: true });
    j.append({ kind: "place", sent: "unknown" });
    const j2 = createJournal(p, { now: () => t.now });
    expect(j2.append({ kind: "receipt" }).n).toBe(5);
    expect(j2.ordersToday()).toBe(2);
    t.now = new Date("2026-12-06T00:00:01Z");
    expect(j2.ordersToday()).toBe(0);
  });
  it("a corrupt line fails closed with its line number", () => {
    const p = join(tmp(), "j.jsonl");
    writeFileSync(p, '{"n":1}\nnot json\n');
    expect(() => createJournal(p).read()).toThrow(/line 2/);
  });
});

describe("DEMO.md", () => {
  it("links Solscan only for real receipt signatures, never for plans or would-place rows", () => {
    const j = memoryJournal({ now: () => new Date("2026-12-05T10:00:00Z") });
    j.append({ kind: "refusal", symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5, verdict: "refused", violations: [{ rule: "marketClosed" }], fits: { options: [{ symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5, check: { verdict: "cleared" } }] }, tier: "A" });
    j.append({ kind: "plan", symbol: "SOL", side: "long", notionalUsd: 250, leverage: 5, verdict: "cleared", plan_id: "abcdef12-0000", liq: { distancePct: 18.3, hypothetical: true }, tier: "A" });
    j.append({ kind: "place", symbol: "SOL", status: "would-place (no funded account)", sent: false, tier: "A" });
    const sig = "4".repeat(87);
    j.append({ kind: "receipt", symbol: "SOL", signature: sig, slot: 9, txStatus: "confirmed", tier: "B" });
    j.append({ kind: "receipt", symbol: "SOL", signature: "not-a-signature", txStatus: "confirmed", tier: "B" });
    const md = renderDemo(j.read());
    expect(md.split("https://solscan.io/tx/").length - 1).toBe(1);
    expect(md).toContain(`https://solscan.io/tx/${sig}`);
    expect(md).toContain("SOL long $250 @5× (cleared)");
    expect(md).toContain("would-place (no funded account)");
    expect(linkedSignatures(j.read()).map((x) => x.signature)).toEqual([sig]);
  });
});
