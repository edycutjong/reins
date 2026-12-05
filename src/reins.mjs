// Wiring: one place that builds the Reins core for the MCP server, the CLI and (keyless) the page functions.
import { join } from "node:path";
import { existsSync } from "node:fs";
import { createPhoenixRest } from "./phoenix/rest.mjs";
import { createPolicyStore, staticPolicyStore, policyPath } from "./policy.mjs";
import { createJournal, memoryJournal } from "./journal.mjs";
import { createPinCheck } from "./pin.mjs";
import { createReins } from "./plan.mjs";
import { tierBStatus } from "./tierb.mjs";

export const PRESETS = { page: join(import.meta.dirname, "..", "policies", "page.json"), demo: join(import.meta.dirname, "..", "policies", "demo.json") };

// Tier B executor, created lazily (the key file is opened only when a cleared, re-checked plan is sent).
const tierBExecutor = (px) => async (status) => {
  const { createExecutor, createRpc, loadSigner } = await import("./phoenix/tx.mjs");
  const signer = await loadSigner(status.keyPath);
  return createExecutor({ px, rpc: createRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com"), signer, owner: status.owner, pdaIndex: status.pdaIndex });
};

// mode "mcp": the user's policy file, fail closed, pinned; real journal; Tier B if the human's files exist.
// mode "cli": same, but an absent user policy falls back to the bundled page preset and SAYS so.
// mode "page": bundled preset, memory journal, Tier A only (no key is ever loaded).
export const buildReins = ({ mode = "mcp", policy, journal, px = createPhoenixRest({ cacheMs: 4000 }) } = {}) => {
  let store, note = null;
  if (mode === "page") store = staticPolicyStore(policy, "policies/page.json (bundled preset)");
  else {
    let path = policy ?? policyPath();
    if (mode === "cli" && !policy && !process.env.REINS_POLICY && !existsSync(path)) {
      note = `no ${path}; using the bundled page preset (${PRESETS.page}). Write your own policy file to change the limits.`;
      path = PRESETS.page;
    }
    store = createPolicyStore(PRESETS[path] ?? path);
  }
  const tierB = mode === "page" ? () => ({ enabled: false, tier: "A", reason: "keyless page: Tier A only" }) : () => tierBStatus();
  // Tier B: the position cap and leverage tier use the account's real open position (owner from TIER_B_OK, else the
  // key's own address — the key file is opened for its public address only). Tier A has no account → 0.
  const ZERO = { longUsd: 0, shortUsd: 0 };
  const existingPositionUsd = mode === "page" ? async () => ZERO : async (symbol, facts, t = tierB()) => {
    if (!t.enabled) return ZERO;
    const { readPositionUsd } = await import("./phoenix/position.mjs");
    const { ReinsUnavailable } = await import("./phoenix/facts.mjs");
    try {
      const authority = t.owner ?? (await (await import("./phoenix/tx.mjs")).loadSigner(t.keyPath)).address;
      return await readPositionUsd(px, authority, symbol, facts);
    } catch (e) {
      throw e instanceof ReinsUnavailable ? e : new ReinsUnavailable("tier-b account", null, e.message); // journaled, fail closed
    }
  };
  // Policy pin (src/pin.mjs). Tier B: the owner named in TIER_B_OK (the Phoenix account's authority), on mainnet;
  // required unless TIER_B_OK says {"pin":"off"}. Otherwise optional: REINS_PIN_OWNER (+ REINS_PIN_NETWORK, default devnet).
  const checkers = new Map();
  const checker = (owner, network) => {
    const k = `${network}:${owner}`;
    if (!checkers.has(k)) checkers.set(k, createPinCheck({ owner, network, rpcUrl: network === "mainnet" ? process.env.SOLANA_RPC_URL || undefined : process.env.REINS_PIN_RPC || undefined }));
    return checkers.get(k);
  };
  const pinFor = mode === "page" ? () => null : (tb) => {
    if (tb.enabled) {
      if (tb.pin === "off") return null;
      const owner = tb.owner ?? process.env.REINS_PIN_OWNER;
      if (!owner) return async () => ({ status: "unconfigured", owner: null, network: "mainnet", note: 'Tier B needs the owner wallet in TIER_B_OK ("owner") to read its pin, or {"pin":"off"} from the owner' });
      return checker(owner, "mainnet");
    }
    const owner = process.env.REINS_PIN_OWNER;
    return owner ? checker(owner, ["mainnet", "local"].includes(process.env.REINS_PIN_NETWORK) ? process.env.REINS_PIN_NETWORK : "devnet") : null;
  };
  // Tier B account reads for close_position, cancel_all and the post-fill liquidation check (I6). Page: none.
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  const tierBReads = mode === "page" ? null : {
    state: async (authority) => (await import("./phoenix/postfill.mjs")).readState(px, authority),
    hawkeye: async (o) => (await import("./phoenix/postfill.mjs")).hawkeyeLiquidation({ rpcUrl, ...o }),
  };
  const reins = createReins({ px, tierBReads, policyStore: store, journal: journal ?? (mode === "page" ? memoryJournal() : createJournal()), tierB, executor: mode === "page" ? null : tierBExecutor(px), existingPositionUsd, pinFor });
  return { reins, px, note };
};
