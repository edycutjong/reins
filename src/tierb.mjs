// Tier B gate. Reins signs a real mainnet order ONLY when the human has put BOTH files in place:
//   ~/.config/reins/phoenix-mainnet.json  the trading keypair (ideally an agent key the owner delegated as
//                                         position_authority: it cannot withdraw or deposit)
//   ~/.config/reins/TIER_B_OK             the most USD the human lets Reins hold open IN TOTAL (gross notional
//                                         across every market, from Phoenix's trader state), e.g. `40`, or JSON
//                                         {"maxUsd": 40, "owner": "<owner wallet pubkey>", "pdaIndex": 0}
// Without both: every place stops after the live re-check with "would-place (no funded account)". The key is
// read only at send time, from that path; it is never copied, logged, printed or returned by any tool.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const tierBDir = () => process.env.REINS_TIERB_DIR ?? join(homedir(), ".config", "reins");

export const tierBStatus = (dir = tierBDir()) => {
  const keyPath = join(dir, "phoenix-mainnet.json");
  const okPath = join(dir, "TIER_B_OK");
  const hasKey = existsSync(keyPath);
  const hasOk = existsSync(okPath);
  if (!hasKey || !hasOk) {
    return { enabled: false, tier: "A", reason: `Tier B needs both ${keyPath} (${hasKey ? "present" : "missing"}) and ${okPath} (${hasOk ? "present" : "missing"}); only the human creates them` };
  }
  const raw = readFileSync(okPath, "utf8").trim();
  let maxUsd, owner = null, pdaIndex = 0, pin = "on";
  try {
    const j = JSON.parse(raw);
    if (typeof j === "number") maxUsd = j;
    else ({ maxUsd, owner = null, pdaIndex = 0, pin = "on" } = j);
  } catch {
    maxUsd = Number(raw);
  }
  if (!(Number.isFinite(maxUsd) && maxUsd > 0)) return { enabled: false, tier: "A", reason: `${okPath} must hold a positive USD budget (e.g. 40); found "${raw.slice(0, 40)}"` };
  return { enabled: true, tier: "B", keyPath, maxUsd, owner, pdaIndex, pin: pin === "off" ? "off" : "on" };
};

// The policy's own position cap must sit inside the human's budget, or Tier B refuses to start a send.
export const budgetViolation = (status, policy) =>
  status.enabled && policy.maxNotionalUsd > status.maxUsd
    ? { rule: "tierBBudget", field: "maxNotionalUsd", source: "TIER_B_OK", value: policy.maxNotionalUsd, limit: status.maxUsd, fix: "none", detail: `policy maxNotionalUsd $${policy.maxNotionalUsd} is above the $${status.maxUsd} the human approved in TIER_B_OK; lower the policy cap` }
    : null;

// Total budget: gross notional open across ALL markets (exposure.accountUsd, Phoenix trader state) + this order.
export const totalBudgetViolation = (status, exposure, order) => {
  if (!status.enabled) return null;
  const open = exposure?.accountUsd;
  if (!Number.isFinite(open)) return { rule: "tierBBudget", field: "accountUsd", source: "/v1/trader/state", value: null, limit: status.maxUsd, fix: "none", detail: "Reins could not total the account's open positions, so it cannot keep the TIER_B_OK budget; refusing" };
  if (open + order.notionalUsd <= status.maxUsd) return null;
  const room = Math.max(0, Math.floor((status.maxUsd - open) * 100) / 100);
  return { rule: "tierBBudget", field: "accountUsd", source: "/v1/trader/state", value: Math.round((open + order.notionalUsd) * 100) / 100, limit: status.maxUsd, fix: "none", detail: `$${Math.round(open * 100) / 100} is already open across the account; this order would take it past the $${status.maxUsd} total the human approved in TIER_B_OK (room left: $${room})` };
};
