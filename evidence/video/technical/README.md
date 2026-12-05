# Technical video: terminal recordings

The four terminal shots in the technical video are these asciinema recordings, replayed frame by frame (xterm.js). Recorded
2026-12-05 (11:27–11:30 UTC) on a fresh `git clone` of this repository at `ba398e7`, in a shell whose `HOME` held no Reins config and
no keys (`drive.sh`). `drive.sh` types each line of the `cmds-*.txt` file (automated keystrokes) and runs it for real with bash.
Only the header's `command` field was shortened (it held a local path); every recorded event is unchanged.

| file | what it shows | numbers it is the source for |
|---|---|---|
| `fresh-clone-npm-test.cast` | `git clone` → `git log -1` → `npm ci` → `npm test` | `ba398e7`; `Tests 179 passed \| 2 skipped (181)` |
| `cli-plan-tsla-live.cast` + `cli-plan-tsla-live.plan.json` | `reins plan TSLA long 250 --lev 5 --policy policies/page.json --json` against live Phoenix mainnet data, no keys | exit code 2; `marketClosed`, `currentState`, `/v1/market/TSLA/next-market-calendar-transition`, `afterHours`; the fits (SOL 18.35 %, BTC 19.26 %, checked 2 of 114) and `sources[]` timings |
| `verify-receipts-mainnet.cast` | `node scripts/verify-receipts.mjs evidence/agent-runs/claude-mainnet/journal.jsonl` (getTransaction on Solana mainnet) | `2/2 receipts verified on chain`, slots 477710931 / 477710971 |
| `mutation-property-test.cast` | loosen `maxLeverage` by one in `src/rules/phoenix.mjs`, run `test/property.test.mjs`, restore | `Property failed after 86 tests`; counterexample leverage 5 under `maxLeverage` 4; restored: `3 passed` |

Replay any of them with `asciinema play <file>.cast`.
