# Security policy

Reins sits between an AI agent and a Phoenix perps account, so a bug that lets an order past the policy is a
security bug, not a feature request.

## Report a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on this repository
(<https://github.com/edycutjong/reins/security/advisories/new>). Do not open a public issue for it.

Useful in a report: the policy file, the order (`plan_order` arguments), the verdict you got, and what you expected.

## In scope

- An order that breaks the loaded policy but is cleared, or a `plan_id` that `place_order` accepts after facts or
  the policy changed.
- Any MCP tool, CLI command or page endpoint that can edit the policy, read or return a private key, or sign
  without the Tier B gate (agent key file + `TIER_B_OK` budget + owner pin matching the policy sha256).
- Leaks of key material into logs, the journal, receipts or the page.

## Out of scope

- Phoenix's own programs and API, and Solana itself: report those to their teams.
- An agent that holds its own Phoenix key and bypasses Reins entirely (documented in the README as a limit).

## Supported versions

Only the latest release on `main` is supported. This is a hackathon project (December 2026); fixes land on `main`.
