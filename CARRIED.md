# CARRIED.md — what came from before the hackathon

The Solana Perps & Prediction Markets rules say: *"judges score what you build during the hackathon"* and
*"Building on an existing project? Say in your description what you added during the hackathon."*
This file is that statement for the code.

**Origin.** Seven venue-agnostic modules were copied (files only, **no git history**) from the author's own earlier
MIT-licensed project [`dreamdex-pilot`](https://github.com/edycutjong/dreamdex-pilot/tree/9393f18) at commit `9393f18` (2026-10-31), an MCP order guard built for a different,
EVM testnet perps venue (dreamDEX on Somnia), plus that project's MIT `LICENSE` text and a `.gitignore` (edited). Nothing
else was carried: no README, no evidence, no wallet addresses, no exchange client, no market code, no tests. At the carry
commit `src/server.mjs` imports four modules that were deliberately not carried, so it does not run until the Phoenix rewrite.

**Scrub applied in the carry commit.** dreamDEX, Somnia and token names replaced in strings and comments, `~/.pilot` →
`~/.reins`, `PILOT_*` env vars → `REINS_*`, `pilot*` identifiers → `reins*`, repo URL pointed at this repo, explorer URL emptied.
Logic unchanged: only identifiers, strings and constants (`NETWORK`, `EXPLORER`, `REPO`) changed. A few venue-specific names
(`sttHeldUntilCancel`, the `Voucher*` error names) and some placeholder wording ("the venue") remain until each file is
rewritten for Phoenix. To check: diff each file here against the same path at the linked origin commit.

| File | Lines at carry | What it does | Planned change for Phoenix (this column is updated as each lands) |
|---|---:|---|---|
| `src/policy.mjs` | 65 | zod-validated user policy file outside the repo; pure `evaluate(policy, facts)` → violations with a next safe action | planned: Phoenix rules (market calendar, leverage tiers, funding, isolated/cross, liquidation floor) and the `fits` re-plan |
| `src/journal.mjs` | 34 | append-only JSONL journal; daily order cap counted from it | planned: Solana fields (signature, slot) |
| `src/signer-lock.mjs` | 107 | one signer process per account (hard-link lock) so two agents cannot race the same key | planned: keyed by Solana authority + Phoenix trader PDA |
| `src/shutdown.mjs` | 15 | shutdown waits for writes in flight so no transaction lands without a journal row | none planned |
| `src/server.mjs` | 197 | MCP stdio server shape (tool registration, error wrapping) | planned: every tool body rewritten against the Phoenix REST API + Rise SDK |
| `src/exchange-errors.mjs` | 49 | exchange refusals in plain words | planned: error table replaced with Phoenix / Solana program errors |
| `src/demo.mjs` | 138 | renders DEMO.md receipts from the journal | planned: Solana explorer links; receipts re-read with `getTransaction` |

Everything else in this repository was written during the hackathon window, which opened on 2026-12-01; the repository's
first commit is 2026-12-05 06:03 +0700 (2026-12-04 23:03 UTC) and every commit is dated inside the window (see `git log`).
