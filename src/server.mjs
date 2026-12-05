// Reins MCP server (stdio): markets, policy, plan_order, place_order, close_position, cancel_all, journal.
// No tool writes the policy, and no tool reads or returns the key. The refusal contract is in every trading
// tool's description so any agent (Claude Code, Codex CLI, …) learns it from the tool list itself.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listMarkets } from "./markets.mjs";

export const VERSION = "0.2.0";
export const TOOL_NAMES = Object.freeze(["markets", "policy", "plan_order", "place_order", "close_position", "cancel_all", "journal"]);

const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const text = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : json(v) }] });
const fail = (v) => ({ isError: true, content: [{ type: "text", text: typeof v === "string" ? v : json(v) }] });
const guard = (label, fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(`${label} failed: ${e?.message ?? e}`);
  }
};

const CONTRACT =
  "REFUSAL CONTRACT: a refused result lists violations (rule, the Phoenix field it read, value vs limit) and `fits` — " +
  "the order that WOULD clear, computed by running the same rules (a lower leverage on the same margin, or the same ticket on " +
  "another market). fits.sameBet, when present, is the user's own bet: the same ticket on the same market after the block " +
  "(calendar reopening or earnings); offer that first. Reins does not queue orders, so re-plan then. Options marked " +
  "differentAsset are a DIFFERENT bet: never switch assets without the user's say-so. Re-plan with a same-market fits option, or tell the user why not. Never try to raise a limit: the policy belongs to the " +
  "user, no tool can change it, and an edited policy file stops every order until the user restarts Reins (the pinned policy stays in force). " +
  "fits.kind \"none\" means no order change fixes it: stop and tell the user why. refused_by \"reins-unavailable\" means NO " +
  "verdict (Phoenix data missing): it is not a pass; retry later.";

// deps: reins (createReins), px (Phoenix REST), client (label for the journal, e.g. "claude-code").
export const createServer = ({ reins, px, client = process.env.REINS_CLIENT ?? "mcp" }) => {
  const server = new McpServer({ name: "reins", version: VERSION });
  const tierNote = () => { const t = reins.tierB(); return t.enabled ? `Tier B: real mainnet orders, total budget $${t.maxUsd} across all markets` : `Tier A: plans only (${t.reason})`; };

  server.registerTool("markets", {
    title: "List Phoenix perp markets",
    description: "List Phoenix perpetual markets (live mainnet data): kind (crypto/equity/commodity, or unclassified for the three FX markets Phoenix leaves without an asset class), calendar state (equities close on weekends; Phoenix then prices them internally), next calendar transition, first-tier max leverage, isolated-only flag, taker fee, mark price, 24 h volume, next earnings date. Filter by symbol, or closed=true for markets whose calendar is not open right now.",
    inputSchema: { symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/).optional().describe("e.g. SOL, TSLA"), closed: z.boolean().optional().describe("only markets that are not open now") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, guard("markets", async ({ symbol, closed }) => {
    const r = await listMarkets(px, { symbol, closed });
    if (symbol && r.count === 0) return fail(`Phoenix has no perp market named ${symbol.toUpperCase()}; call markets with no symbol for the list.`);
    return text(r);
  }));

  server.registerTool("policy", {
    title: "Show the user's trading policy (read-only)",
    description: "Show the user's limits in force, the file they come from, its pinned sha256, and whether it is still intact. Read-only: only the user edits the file; there is no tool to change it, and a changed file refuses every order until the user restarts Reins.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guard("policy", async () => {
    const c = reins.policyStore.check();
    const pinned = reins.policyStore.pinned();
    return text({ intact: c.ok, ...(c.ok ? {} : { refusing: c.rule, detail: c.detail }), path: reins.policyStore.path, sha256: pinned?.hash ?? null, policy: pinned?.policy ?? null, placedOrdersTodayUtc: reins.journal.ordersToday(), tier: tierNote(), editableBy: "the user only (edit the file, then restart Reins); no tool can change it" });
  }));

  server.registerTool("plan_order", {
    title: "Plan a Phoenix perp order (no transaction)",
    description: "Check an order against the user's policy on LIVE Phoenix data, with no transaction: market calendar (closed / closing soon), earnings window, Phoenix leverage tier for this size, open-interest cap, funding against your side, margin mode, position cap, liquidation distance (Phoenix's Rise margin engine run locally on a hypothetical isolated account; with Tier B also Phoenix's own builder estimate at place time), slippage walked through the live book, daily order cap. Isolated margin = notionalUsd ÷ leverage. Cleared → a single-use plan_id (lifetime set by the user's policy, 60 s in the presets) and a card with every number and its Phoenix source. Writes a journal row. With the user's Tier B files, shorts are refused (no sell-side price bound yet) and the policy cap and the account's total open notional (every market, from Phoenix's trader state) must fit the user's approved budget. " + CONTRACT,
    inputSchema: {
      symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/).describe("Phoenix symbol, e.g. SOL, BTC, TSLA"),
      side: z.enum(["long", "short"]),
      notionalUsd: z.number().positive().max(10_000_000).describe("position size in USD"),
      leverage: z.number().positive().max(100).describe("e.g. 5 (margin = notionalUsd / leverage)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, guard("plan_order", async (args) => {
    const r = await reins.plan(args, { client });
    return r.verdict === "cleared" ? text(r) : fail(r);
  }));

  server.registerTool("place_order", {
    title: "Place a cleared plan (real mainnet order only with the user's Tier B files)",
    description: "Place the order of a cleared plan_order result. Refuses an unknown, used or expired plan_id and a changed policy; re-fetches live Phoenix data and re-runs every rule; if a rule now fails it is refused with what fits, and the result lists which facts changed since the plan. With the user's Tier B files: Phoenix builds the unsigned order, Reins requires Phoenix's liquidation estimate to agree with the local margin engine, refuses any instruction whose program is outside an allowlist (Phoenix, Ember, Flicker, Hawkeye, Flame, Flight, Compute Budget; program ids, from the Rise SDK) or that needs a signer other than its key, signs (with a key that cannot withdraw IF the user delegated it as position_authority — see reins delegate), sends, and re-reads the transaction (signature + slot). Without them it stops at status \"would-place (no funded account)\" — never a fake signature. " + CONTRACT,
    inputSchema: { plan_id: z.string().uuid().describe("plan_id from plan_order") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, guard("place_order", async ({ plan_id }) => {
    const r = await reins.place({ plan_id }, { client });
    return r.verdict === "refused" || r.verdict === "send_failed" ? fail(r) : text(r);
  }));

  server.registerTool("close_position", {
    title: "Close one market's isolated position (Tier B, reduce-only)",
    description: "Reduce-only market close of the account's position in one market, from its isolated subaccount. Never blocked by the policy (it only reduces risk). Needs the user's Tier B files (tierBNotEnabled without them). Reads the position from Phoenix's trader state, has Phoenix build a reduce-only order (the close of a long refuses to sell more than 1 % under the mark), checks every instruction's program and signer, signs, sends, re-reads the transaction, then re-reads the account. No position → nothing-to-close (nothing sent).",
    inputSchema: { symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, guard("close_position", async ({ symbol }) => {
    const r = await reins.close({ symbol }, { client });
    return r.verdict === "refused" || r.verdict === "send_failed" ? fail(r) : text(r);
  }));

  server.registerTool("cancel_all", {
    title: "Check for resting orders (Tier B)",
    description: "Reins' own orders are immediate market orders and never rest, so there is nothing of Reins' to cancel. This reads the account (Phoenix trader state): nothing resting → nothing-to-cancel; anything resting was placed outside Reins → refused with the count (cancel it on phoenix.trade). Sends no transaction. Needs the user's Tier B files.",
    inputSchema: { symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, guard("cancel_all", async () => {
    const r = await reins.cancelAll({ client });
    return r.verdict === "refused" ? fail(r) : text(r);
  }));

  server.registerTool("journal", {
    title: "Read the journal",
    description: "The append-only journal of every plan, refusal (by the policy, by Reins, by the exchange) and placement, newest last, with the Phoenix sources each verdict used.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional().describe("how many recent rows (default 20)"),
      kind: z.enum(["plan", "refusal", "place", "close", "receipt", "exchange_error"]).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guard("journal", async ({ limit = 20, kind }) => {
    const all = reins.journal.read();
    const rows = kind ? all.filter((e) => e.kind === kind) : all;
    return text({ path: reins.journal.path, total: rows.length, rows: rows.slice(-limit).map(({ sources, ...r }) => r) });
  }));

  return server;
};
