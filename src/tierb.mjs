// Tier B gate. Reins signs a real mainnet order ONLY when the human has put BOTH files in place:
//   ~/.config/reins/phoenix-mainnet.json  the trading keypair (ideally an agent key the owner delegated as
//                                         position_authority: it cannot withdraw or deposit)
//   ~/.config/reins/TIER_B_OK             the most USD the human lets Reins risk, e.g. `40`, or JSON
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
  let maxUsd, owner = null, pdaIndex = 0;
  try {
    const j = JSON.parse(raw);
    if (typeof j === "number") maxUsd = j;
    else ({ maxUsd, owner = null, pdaIndex = 0 } = j);
  } catch {
    maxUsd = Number(raw);
  }
  if (!(Number.isFinite(maxUsd) && maxUsd > 0)) return { enabled: false, tier: "A", reason: `${okPath} must hold a positive USD budget (e.g. 40); found "${raw.slice(0, 40)}"` };
  return { enabled: true, tier: "B", keyPath, maxUsd, owner, pdaIndex };
};

// The policy's own position cap must sit inside the human's budget, or Tier B refuses to start a send.
export const budgetViolation = (status, policy) =>
  status.enabled && policy.maxNotionalUsd > status.maxUsd
    ? { rule: "tierBBudget", field: "maxNotionalUsd", source: "TIER_B_OK", value: policy.maxNotionalUsd, limit: status.maxUsd, fix: "none", detail: `policy maxNotionalUsd $${policy.maxNotionalUsd} is above the $${status.maxUsd} the human approved in TIER_B_OK; lower the policy cap` }
    : null;
