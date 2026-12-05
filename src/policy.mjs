// policy.json: the user's limits. The agent can read the policy (the `policy` tool) but no tool can change it;
// it lives outside the repo in ~/.reins/policy.json (or $REINS_POLICY). Fail closed: a missing, unreadable or
// invalid file refuses every order, and a file that changes while Reins runs refuses every order until a
// human restarts it (the hash is pinned at start). Values are the user's choices, not measurements.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";

export const PolicySchema = z
  .object({
    version: z.literal(1),
    allowedMarkets: z.array(z.string().min(1).max(16)).min(1), // ["*"] = every Phoenix market
    maxLeverage: z.number().positive().max(100),
    maxNotionalUsd: z.number().positive(), // cap on the POSITION the order leaves in that market, not the order
    minLiqDistancePct: z.number().min(0).max(100),
    blockWhenMarketClosed: z.boolean(),
    minMinutesToCloseTransition: z.number().int().min(0).max(24 * 60),
    earningsWindowDays: z.number().int().min(0).max(60),
    maxAnnualisedFundingAgainstPct: z.number().min(0),
    allowCrossMarkets: z.boolean(),
    maxSlippageBps: z.number().min(0).max(10_000),
    dailyOrderCap: z.number().int().min(0),
    maxPlansPerMinute: z.number().int().min(1).max(600),
    liqSourceToleranceBps: z.number().min(0).max(10_000),
    planTtlSec: z.number().int().min(5).max(600).default(60),
  })
  .strict();

export const reinsHome = () => process.env.REINS_HOME ?? join(homedir(), ".reins");
export const policyPath = () => process.env.REINS_POLICY ?? join(reinsHome(), "policy.json");

export class PolicyError extends Error {
  constructor(rule, path, detail) {
    super(`policy ${path}: ${detail}`);
    Object.assign(this, { name: "PolicyError", rule, path, detail, reinsUser: true });
  }
}

export const hashText = (text) => createHash("sha256").update(text).digest("hex");

// Parse policy text. Throws PolicyError(policyInvalid) with every zod issue named; never falls back to defaults.
export const parsePolicy = (text, path = "(inline)") => {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new PolicyError("policyInvalid", path, `not valid JSON (${e.message})`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new PolicyError("policyInvalid", path, "must be a JSON object of policy keys");
  const r = PolicySchema.safeParse(doc);
  if (!r.success) throw new PolicyError("policyInvalid", path, r.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; "));
  const p = r.data;
  return Object.freeze({ ...p, allowedMarkets: Object.freeze(p.allowedMarkets.map((s) => s.toUpperCase())) });
};

export const loadPolicy = (path = policyPath()) => {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new PolicyError(e.code === "ENOENT" ? "policyMissing" : "policyInvalid", path, e.code === "ENOENT" ? "no policy file; Reins refuses every order until the user writes one (example: policies/demo.json)" : `unreadable (${e.code ?? e.message})`);
  }
  return { policy: parsePolicy(text, path), hash: hashText(text), path };
};

// Pin at start; check before every plan and place. Read-only: there is no write path in this module.
export const createPolicyStore = (path = policyPath(), { read = (p) => readFileSync(p, "utf8") } = {}) => {
  let pinned = null;
  let startError = null;
  let tampered = null; // first time the file differed from the pinned hash (latched until restart)
  try {
    const text = read(path);
    pinned = { policy: parsePolicy(text, path), hash: hashText(text), path };
  } catch (e) {
    startError = e instanceof PolicyError ? e : new PolicyError(e.code === "ENOENT" ? "policyMissing" : "policyInvalid", path, e.code === "ENOENT" ? "no policy file; Reins refuses every order until the user writes one (example: policies/demo.json)" : e.message);
  }
  // { ok: true, policy, hash } or { ok: false, rule, detail } — the caller refuses on !ok.
  const check = () => {
    if (startError) return { ok: false, rule: startError.rule, detail: startError.detail, path };
    let text;
    try {
      text = read(path);
    } catch (e) {
      return { ok: false, rule: "policyChanged", detail: `the policy file was removed or became unreadable after start (${e.code ?? e.message}); restart Reins after fixing it`, path, pinnedHash: pinned.hash };
    }
    const hash = hashText(text);
    if (hash !== pinned.hash) tampered ??= { at: new Date().toISOString(), hash };
    // Latched: once the file differed from the pinned hash, reverting it does not resume trading — only a restart does.
    if (tampered && hash === pinned.hash) return { ok: false, rule: "policyChanged", detail: `the policy file was changed after start (seen ${tampered.at}) and later restored; every order stays refused until a human restarts Reins`, path, pinnedHash: pinned.hash, nowHash: hash };
    if (hash !== pinned.hash) return { ok: false, rule: "policyChanged", detail: `the policy file changed after start (pinned sha256 ${pinned.hash.slice(0, 12)}…, now ${hash.slice(0, 12)}…); every order is refused until a human restarts Reins`, path, pinnedHash: pinned.hash, nowHash: hash };
    return { ok: true, policy: pinned.policy, hash: pinned.hash, path };
  };
  return { path, check, pinned: () => pinned, startError: () => startError };
};

// A policy object that never touched disk (the keyless page's bundled preset, tests).
export const staticPolicyStore = (policy, label = "(bundled preset)") => {
  const p = parsePolicy(JSON.stringify(policy), label);
  const hash = hashText(JSON.stringify(policy));
  return { path: label, check: () => ({ ok: true, policy: p, hash, path: label }), pinned: () => ({ policy: p, hash, path: label }), startError: () => null };
};

export const marketAllowed = (policy, symbol) => policy.allowedMarkets.includes("*") || policy.allowedMarkets.includes(String(symbol).toUpperCase());
