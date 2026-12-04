# CARRIED.md — what came from before the hackathon

The Solana Perps & Prediction Markets rules say: *"judges score what you build during the hackathon"* and
*"Building on an existing project? Say in your description what you added during the hackathon."*
This file is that statement for the code.

**Origin.** Seven venue-agnostic modules were copied (files only, **no git history**) from the author's own earlier
MIT-licensed project `dreamdex-pilot` at commit `9393f18` (2026-10-31), an MCP order guard built for a different,
EVM testnet perps venue (dreamDEX on Somnia). Nothing else was carried: no README, no evidence, no wallet addresses,
no exchange client, no market code, no tests.

**Scrub applied in the carry commit.** Venue and chain names replaced with neutral placeholders, `~/.pilot` → `~/.reins`,
`PILOT_*` env vars → `REINS_*`, repo URL pointed at this repo. Logic unchanged in this commit.

| File | Lines at carry | What it does | What changes for Phoenix (tracked in later commits) |
|---|---:|---|---|
| `src/policy.mjs` | 65 | zod-validated user policy file outside the repo; pure `evaluate(policy, facts)` → violations with a next safe action | Phoenix rules (market calendar, leverage tiers, funding, isolated/cross, liquidation floor) and the `fits` re-plan are new |
| `src/journal.mjs` | 34 | append-only JSONL journal; daily order cap counted from it | Solana fields (signature, slot) are new |
| `src/signer-lock.mjs` | 107 | one signer process per account (hard-link lock) so two agents cannot race the same key | keyed by Solana authority + Phoenix trader PDA |
| `src/shutdown.mjs` | 15 | shutdown waits for writes in flight so no transaction lands without a journal row | unchanged |
| `src/server.mjs` | 197 | MCP stdio server shape (tool registration, error wrapping) | every tool body is rewritten against the Phoenix REST API + Rise SDK |
| `src/exchange-errors.mjs` | 49 | exchange refusals in plain words | the error table is replaced with Phoenix / Solana program errors |
| `src/demo.mjs` | 138 | renders DEMO.md receipts from the journal | links point at Solana explorers; receipts re-read with `getTransaction` |

Everything else in this repository was written between 2026-12-01 and 2026-12-08 (see `git log`).
