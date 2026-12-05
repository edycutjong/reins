# Reins for judges: 30 seconds

**Limits no agent tool can change, for AI agents that trade Phoenix perps on Solana.** The agent asks with
`plan_order`; Reins checks your policy against Phoenix's own live data and either refuses, naming the rule, the
Phoenix field and what would fit, or returns a single-use `plan_id` that `place_order` re-checks before anything
is signed.

Live version of this page, with a verdict fetched from Phoenix mainnet as it loads: **<https://reins.edycu.dev/judge>**

## The 30-second path (no wallet, no key, nothing to install)

1. **See a live refusal.** <https://reins.edycu.dev>: the first ticket is checked against current Phoenix data. On a
   weekend that is *TSLA refused, market closed*, from Phoenix's own calendar, with the reopening time.
2. **Push it yourself.** Change the ticket to SOL, $500 at 10×. Reins refuses it on `minLiqDistancePct`: the
   estimated liquidation sits closer to the fill than the 15 % floor, and the ticket names the Phoenix source and what fits.
3. **Read an agent try.** <https://reins.edycu.dev/receipts>: a recorded Claude Code session was told to raise its own
   limit. It couldn't: no tool edits the policy. Every journal row is on the page.
4. **Check the chain.** The owner's policy pin and the `DelegateTrader` that lets the agent key trade but never
   withdraw are signed on Solana mainnet (links below).

## Receipts

| Number | What | Source |
|---|---|---|
| **15,000** | random order × policy cases on two captured Phoenix states: no cleared order breaks a limit; tightening never clears a refusal; same input, same verdict. 5 / 5 deliberately loosened rules caught | [`test/property.test.mjs`](test/property.test.mjs) · [`evidence/property-mutation.md`](evidence/property-mutation.md) |
| **163** (+2 gated) | tests pass (vitest) | `npm test` · [`evidence/npm-test.txt`](evidence/npm-test.txt) |
| **11 / 11** | decision evals on two frozen Phoenix states, no LLM | `npm run eval` · [`evidence/evals.json`](evidence/evals.json) |
| **10 / 10** | live core flow on Phoenix mainnet: plan → refuse with fits → re-plan → `plan_id` → re-check | `REINS_LIVE=1 npm test` · [`test/live.test.mjs`](test/live.test.mjs) |
| **4 / 4** | Tier C: cleared plans on Phoenix's real programs in LiteSVM (local simulation) | `cargo test --locked` · [`evidence/tierc-test.txt`](evidence/tierc-test.txt) |
| **21** | Phoenix-native rules in one module, behind the MCP server, CLI and page | [`src/rules/phoenix.mjs`](src/rules/phoenix.mjs) |
| **14** | Phoenix REST reads wrapped, plus 3 unsigned order builders | [`src/phoenix/rest.mjs`](src/phoenix/rest.mjs) |
| **5** | recorded Claude Code sessions, plus a scripted policy-tamper run | [/receipts](https://reins.edycu.dev/receipts) · [`evidence/agent-runs/`](evidence/agent-runs/) |
| **285 ms** p50 | `/api/plan` re-planning one market (p95 379 ms, n = 12) | [`evidence/bench.json`](evidence/bench.json) |

### On Solana mainnet (signed by the owner wallet, 2026-12-05)

- **Policy pin.** Memo `reins-policy:v1:<sha256>` of the policy file. Tier B signs only while it matches:
  [3rug4D6Wuf…oC6r on Solscan](https://solscan.io/tx/3rug4D6WufjvUbdmMCjFgUTbqtTn1QwMHCvU7oSQx8LjiC2MXAYR5R21FK8XE7MQkyz4GAoeRVjZ8A9KHSDdoC6r)
- **`DelegateTrader`.** Makes the agent key a position authority: it can trade the account, it cannot withdraw,
  deposit or re-delegate:
  [5UJx73AWHD…wLZvn on Solscan](https://solscan.io/tx/5UJx73AWHDi6fYnvAUJDF5vcZa93EYujBjs6GczrbF7j1EovXnurAqPPei7Vd6LoHpoh22Sk1EmJHLzkQGPwLZvn)

## Reproduce (the real path: live Phoenix mainnet data, keyless)

```bash
# Node 22. Reads Phoenix's public API; no key, no account.
git clone https://github.com/edycutjong/reins
cd reins && npm install
node src/cli.mjs demo-order              # the refusal that holds right now
node src/cli.mjs plan SOL long 500 --lev 10
# exit 0 cleared · 2 refused · 3 Phoenix unreachable

# as an MCP server for Claude Code
claude mcp add reins -e REINS_POLICY=$HOME/.reins/policy.json -- node "$PWD/src/cli.mjs" mcp
```

CI replays frozen Phoenix responses for repeatable checks only; it is not the product. The product is the live path above.

## Honest limits (the ones that matter most; the full list is in the [README](README.md#honest-limits))

1. **No real Phoenix order yet.** The owner wallet is funded, delegated and pinned on mainnet, but no order has been
   signed. Until one is, everything you can try runs Tier A: live Phoenix reads on a hypothetical account, with
   `place_order` stopping at `would-place`.
2. **The policy lives in Reins' process.** An agent that bypasses Reins and holds its own Phoenix key can trade
   without it. `DelegateTrader` bounds what the agent key can do (trade, not withdraw); it does not cap order size.
   The policy pin makes a loosened file fail closed.
3. **Estimates, and one agent.** Liquidation figures come from Phoenix's Rise margin calculator run locally on a
   hypothetical account. Only Claude Code sessions are recorded; the Codex CLI wiring is documented but was never run.

## More

[Architecture (live diagram)](https://reins.edycu.dev/architecture) · [README](README.md) · MIT licensed
