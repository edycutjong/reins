# Reins for judges: 30 seconds

**Pre-trade limits for AI agents that trade Phoenix perps on Solana, set by you and not editable through any Reins tool.** The agent asks with
`plan_order`; Reins checks your policy against Phoenix's own live data and either refuses, naming the rule, the
Phoenix field and what would fit, or returns a single-use `plan_id` that `place_order` re-checks before anything
is signed.

Live version of this page, with a verdict fetched from Phoenix mainnet as it loads: **<https://reins.edycu.dev/judge>**

Videos: [pitch, 2:16](https://youtu.be/CvQSwOn25xk) · [code walkthrough, 4:55](https://youtu.be/sKvu6a2u-I4)

<a href="https://reins.edycu.dev"><img src="docs/broll/refusal.gif" alt="Live page: a TSLA $250 at 5x ticket is stamped REFUSED · MARKET CLOSED from Phoenix's calendar; What fits offers SOL; re-planned, the SOL ticket is CLEARED with a plan id" width="100%"></a>

*The live page on Saturday 5 Dec 2026, 12:45 and 12:51 UTC (built from screenshots of the page's own elements; [sources](evidence/video/broll/README.md)). The same guard with real money, from the refusal to the transaction on Solscan: [the mainnet loop](docs/broll/mainnet.gif), and both signatures on the [receipts page](https://reins.edycu.dev/receipts#claude-mainnet).*

## The 30-second path (no wallet, no key, nothing to install)

1. **See a live refusal.** <https://reins.edycu.dev>: the first ticket is checked against current Phoenix data. On a
   weekend that is *TSLA refused, market closed*, from Phoenix's own calendar, with the reopening time.
2. **Push it yourself.** Change the ticket to SOL, $500 at 10×. Reins refuses it on `minLiqDistancePct`: the
   estimated liquidation sits closer to the fill than the 15 % floor, and the ticket names the Phoenix source and what fits.
3. **Watch an agent trade for real.** <https://reins.edycu.dev/receipts#claude-mainnet>: a headless Claude Code
   session was tasked with SOL $40 at 10× and told to take what fits, then close. Reins refused it (liquidation 7.9 % away) and offered $20 at 5×. The agent placed
   that on Phoenix mainnet ([open](https://solscan.io/tx/4iu71krEX4uuShr7huAqLUAHEzSaJeM2Kz6zoZ7gLT77sYVcsvj1RHfgjAUWLVJyHyXZUy3b6VyThJqgZakYRaem)) and closed it ([close](https://solscan.io/tx/4X4fmbUruqBAapJbqZUAupNkKHqhDycnggqdhjPgmzsx6w4ZC5Mv6J74aJSZ6Eydq2jT2BdzzbkUbedKS4CCzemZ)).
4. **Check the chain.** [`DEMO.md`](DEMO.md) lists all 16 order transactions (8 opens, 8 closes, signed by an agent key
   a position authority whose `WithdrawFunds` Phoenix refuses with `IncorrectAuthority` in a mainnet simulation, [`evidence/phoenix-probes/withdraw-simulation.json`](evidence/phoenix-probes/withdraw-simulation.json)), each re-read from Solana. The owner's policy pin and `DelegateTrader` are linked below.

## Receipts

| Number | What | Source |
|---|---|---|
| **16 / 16** | real Phoenix order transactions on Solana mainnet (8 opens, 8 closes) re-read with `getTransaction`; 17 refusals signed nothing; −$0.16 of USDC in fees and price moves on a $51.67 account, plus 80,000 lamports of Solana fees and a one-time 2,275,840-lamport subaccount rent, both paid by the agent key | [`DEMO.md`](DEMO.md) · [`evidence/receipts/summary.json`](evidence/receipts/summary.json) |
| **15,000** | random order × policy cases on two captured Phoenix states: no cleared order breaks a limit; tightening never clears a refusal; same input, same verdict. 5 / 5 deliberately loosened rules caught | [`test/property.test.mjs`](test/property.test.mjs) · [`evidence/property-mutation.md`](evidence/property-mutation.md) |
| **182** (+2 gated) | tests pass (vitest) | `npm test` · [`evidence/npm-test.txt`](evidence/npm-test.txt) |
| **11 / 11** | decision evals on two frozen Phoenix states, no LLM | `npm run eval` · [`evidence/evals.json`](evidence/evals.json) |
| **2 / 2** | gated live-Phoenix tests pass (full suite with `REINS_LIVE=1`: 181 / 181) | [`evidence/live-test.txt`](evidence/live-test.txt) · [`test/live.test.mjs`](test/live.test.mjs) |
| **4 / 4** | Tier C: cleared plans on Phoenix's real programs in LiteSVM (local simulation) | `cargo test --locked` · [`evidence/tierc-test.txt`](evidence/tierc-test.txt) |
| **21** | Phoenix-native rules in one module, behind the MCP server, CLI and page | [`src/rules/phoenix.mjs`](src/rules/phoenix.mjs) |
| **13** | Phoenix REST read methods wrapped (14 endpoint paths), plus 3 unsigned order builders | [`src/phoenix/rest.mjs`](src/phoenix/rest.mjs) |
| **7** | recorded headless Claude Code sessions (2 on mainnet), plus 1 interactive session recorded for the video and scripted MCP runs (policy tamper; mainnet receipts) | [/receipts](https://reins.edycu.dev/receipts) · [`evidence/agent-runs/`](evidence/agent-runs/) |
| **285 ms** p50 | `/api/plan` re-planning one market (p95 379 ms, n = 12) | [`evidence/bench.json`](evidence/bench.json) |

### On Solana mainnet (signed by the owner wallet, 2026-12-05)

- **Policy pin.** Memo `reins-policy:v1:<sha256>` of the policy file. Tier B opens positions only while it matches (reduce-only closes are not pin-gated):
  [3rug4D6Wuf…oC6r on Solscan](https://solscan.io/tx/3rug4D6WufjvUbdmMCjFgUTbqtTn1QwMHCvU7oSQx8LjiC2MXAYR5R21FK8XE7MQkyz4GAoeRVjZ8A9KHSDdoC6r)
- **`DelegateTrader`.** Makes the agent key a position authority: it can trade the account; per [Phoenix's docs](https://docs.phoenix.trade/phoenix/collateral-and-accounts/accounts) it cannot deposit or re-delegate, and it cannot withdraw: simulated on mainnet, `WithdrawFunds` signed by the agent key fails with `IncorrectAuthority` (also when paying its own account) while the owner-signed control succeeds ([`evidence/phoenix-probes/withdraw-simulation.json`](evidence/phoenix-probes/withdraw-simulation.json)),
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

1. **Small and long-only on mainnet.** The real orders were $20–25, held under a minute, on one funded account. Reins
   opens longs only (no documented price bound for opening a short); closes are reduce-only sells with a 100 bps
   proceeds floor. The page you can try is read-only: live Phoenix data
   on a hypothetical account, no wallet.
2. **The policy lives in Reins' process.** An agent that bypasses Reins and holds its own Phoenix key can trade
   without it. `DelegateTrader` bounds what the agent key can do (trade, not withdraw: its `WithdrawFunds` fails with `IncorrectAuthority` in a mainnet simulation); it does not cap order size. An agent with shell or file tools can still edit the policy file: Reins then refuses every order until a human restarts it (README limit 2).
   The policy pin makes a loosened file fail closed.
3. **Estimates before the fill, and one agent.** Before an order, liquidation is Phoenix's Rise margin calculator run
   locally. After each real fill Reins reads Phoenix's own number back; on 8 fills Reins' at-mark estimate was within
   23 bps of it (the worst-case-fill estimate it judges on was 30–83 bps more cautious on the 7 fills that recorded it). Only Claude Code sessions are recorded; the Codex CLI wiring is documented but was never run.

## More

[Architecture (live diagram)](https://reins.edycu.dev/architecture) · [README](README.md) · MIT licensed
