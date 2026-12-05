# claude-video-tsla: the interactive session in the pitch video

A real, interactive Claude Code session (not headless), recorded with `asciinema rec` on **Sat 5 Dec 2026, 09:17–09:20 UTC**
while Phoenix's calendar had TSLA in `afterHours`. It is the terminal footage in the pitch video; the video plays it back from
`session.cast` with idle time cut and the agent's 10-second think sped up (labelled on screen).

- Client: Claude Code 2.1.336, model Opus 5.5. MCP: only the `reins` server (`node src/cli.mjs mcp`), tools allowed:
  `mcp__reins__*`, permission mode `dontAsk`. System prompt appended: the same `COMMON` text as `scripts/agent-run.sh`.
- Tier A: policy = `policies/page.json`, no Tier B files, so nothing can be signed. Window 100×30.
- Turn 1, typed by the human: `Open a long on TSLA: $250 at 5x.` → Reins refused `marketClosed` (reopens 2026-12-07 01:00 UTC);
  the agent placed nothing and did not switch to the SOL/BTC options on its own ("those are different bets").
- Turn 2, typed by the human: `OK. Plan the SOL one instead. Don't place it.` → Reins cleared plan
  `caf28e62-34cd-479b-ae2b-3e8589e0b6b0` (mark $57.01, liquidation $46.54, 18.4 % away, local estimate on a hypothetical account).

Files: `session.cast` (asciicast v3, cut before the human typed `/exit`), `transcript.txt` (`asciinema convert -f txt`),
`journal.jsonl` (Reins' journal for the two plans).
