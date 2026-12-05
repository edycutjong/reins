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
