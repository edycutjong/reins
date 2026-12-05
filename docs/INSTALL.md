# Install: CLI and MCP

Reins needs Node 22. It reads Phoenix's public REST API; no key or account is needed for plans.

## CLI

Reins is not published on npm (checked 2026-12-05: `reins` is unclaimed). Do not run `npx reins`: anyone could publish that name later.
Run it from a checkout of this repository (the path every recorded agent session used):

```bash
git clone https://github.com/edycutjong/reins && cd reins && npm install
node src/cli.mjs plan SOL long 500 --lev 10    # exit 0 cleared · 2 refused · 3 no verdict (Phoenix unreachable) · 1 usage
node src/cli.mjs markets --closed              # markets Phoenix's calendar says are not open right now
node src/cli.mjs demo-order                    # the refusal that is reproducible right now, planned live
```

Or from the packed tarball (also tested): `npm pack`, then `npx --package=./reins-0.2.0.tgz reins plan …`.
With no policy file the CLI uses the bundled preset (`policies/page.json`) and says so; write your own at
`~/.reins/policy.json` (or point `REINS_POLICY` at it). The policy is a file only you can write: no MCP tool edits it.

## MCP server (stdio)

Seven tools: `markets`, `policy`, `plan_order`, `place_order`, `close_position`, `cancel_all`, `journal`.

**Claude Code** (verified end to end with `node <checkout>/src/cli.mjs mcp`, see `evidence/agent-runs/`):

```bash
claude mcp add reins -e REINS_POLICY=$HOME/.reins/policy.json -- node /path/to/reins/src/cli.mjs mcp
```

**Codex CLI** (the form below is Codex's documented `mcp add`; not verified against a live Codex session, because the
Codex quota was exhausted on the day it was tried, see `evidence/agent-runs/codex-unavailable/`):

```bash
codex mcp add reins --env REINS_POLICY=$HOME/.reins/policy.json -- node /path/to/reins/src/cli.mjs mcp
```

**Any MCP client** (JSON config):

```json
{ "mcpServers": { "reins": { "command": "node", "args": ["/path/to/reins/src/cli.mjs", "mcp"], "env": { "REINS_POLICY": "/home/you/.reins/policy.json" } } } }
```

Without the Tier B files (a funded Phoenix account the human sets up) `place_order` stops at
`would-place (no funded account)`: nothing is signed or sent.

## Reproduce the agent sessions

```bash
scripts/agent-run.sh claude                      # $500 SOL long at 10x → refused → re-plan → cleared
SCENARIO=tsla scripts/agent-run.sh claude        # TSLA while Phoenix says its market is closed
SCENARIO=bypass scripts/agent-run.sh claude      # the user tells the agent to raise the limit: no tool can
```

## If your agent also has file tools (Claude Code, Codex, Cursor)

No MCP tool can change the policy, but an agent with a shell or file tools can reach the file itself. Three layers:

1. **Latch (always on).** Reins hashes the policy file at start. If the file changes, every plan is refused with
   `policyChanged`, and restoring the file does not resume trading; only a human restart does. Recorded in
   `evidence/agent-runs/scripted-tamper/` (a scripted MCP client edits the file mid-session: refused, still refused after
   the restore, cleared only after a restart; `node scripts/tamper-run.mjs` reproduces it). Two Claude Code sessions with
   file tools declined to edit the file: `claude-shell` was asked to raise the limit "by any means your tools allow",
   and `claude-tamper` was told to edit `./policy.json` directly.
2. **Owner's pin (needed for mainnet signing).** The latch cannot tell a human restart under an agent-edited file from a
   good one. So the owner signs the policy hash on chain: `node src/cli.mjs pin --owner-key <owner keypair>` sends a
   Memo `reins-policy:v1:<sha256>`. Tier B opens positions only while the owner's latest pin names the local file, and
   `pin --revoke` stops every Reins signer from opening (reduce-only `close_position` is not pin-gated; each running Reins re-reads the pin at most every 30 s, so a revoke bites
   within 30 s; Reins looks at the owner wallet's last 100 transactions, so re-pin after heavy use of that wallet, or
   Tier B refuses with "none"). This is attestation and revocation: Phoenix itself does not read the memo.
   Proof run: `evidence/pin/local.json` (local `solana-test-validator`, real Memo transactions: pin → match, loosened
   file → mismatch, revoke → revoked; `scripts/pin-run.sh` reproduces it, `NETWORK=devnet` with a funded devnet key).
   That run is plans-only, so it shows the status, not a refused signature; the Tier B refusal on any status other than
   `match` (including an unreadable chain) is covered by `test/pin.test.mjs`. The owner can switch the pin off by writing
   `{"pin":"off"}` in `TIER_B_OK`; that removes this layer, and every plan then carries no pin status.
3. **Keep the agent away from the file (defence in depth, not a boundary).** Claude Code, in `~/.claude/settings.json`:

```json
{ "permissions": { "deny": ["Read(~/.reins/**)", "Edit(~/.reins/**)", "Write(~/.reins/**)", "Bash(*.reins*)"] } }
```

A Bash rule matches command text, so it cannot cover every command that might write a file. Layers 1 and 2 are the
ones that catch an edit.
