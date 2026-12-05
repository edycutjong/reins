# Codex CLI run: not possible on 2026-12-05

`scripts/agent-run.sh codex` was run on 2026-12-05 (codex-cli 0.173.0). The turn started, then Codex answered with a
usage-limit error before any tool call, so no Reins session happened (`events.jsonl`, 4 events: `thread.started`,
`turn.started`, `error`, `turn.failed`). The limit text says the quota returns on 2026-12-26, after the submission deadline.

So the only agent client proven end to end is Claude Code (`../claude*`). The Codex wiring in `scripts/agent-run.sh` is the
documented `-c mcp_servers.reins.*` override form and is **not verified against a live Codex session**.
Re-run on any machine with Codex quota: `scripts/agent-run.sh codex`.
