# Contributing to Reins

Thanks for looking. Reins is small on purpose: one rules module (`src/rules/phoenix.mjs`) behind three surfaces
(MCP server, CLI, page API). Contributions that keep it that way are the easiest to merge.

## Set up

```bash
git clone https://github.com/edycutjong/reins && cd reins
npm install                       # Node 22+
npm test                          # unit + property tests, frozen Phoenix fixtures, no network
npm run eval                      # 11 decision evals on two captured Phoenix states
REINS_LIVE=1 npm test             # adds the live flow against Phoenix mainnet (keyless, read-only)
node src/cli.mjs demo-order       # the live refusal, end to end
```

Tier C (`tierc/`, Rust) runs cleared plans on Phoenix's real programs inside LiteSVM:
`cd tierc && PHOENIX_MAINNET_BPF_PROGRAMS=1 cargo test --locked` (needs network to fetch the programs).

## Rules for a change

- **A new rule** goes in `src/rules/phoenix.mjs`, names the Phoenix field and endpoint it reads, and says what would
  fit. Add pass / refuse / boundary cases to `test/rules.test.mjs`; the property tests in `test/property.test.mjs`
  must still pass.
- **No surface may edit the policy or touch a key.** `test/surfaces.test.mjs` enforces this for MCP tools; keep it green.
- **Facts come from Phoenix, not from us.** Tests use captured real responses (`test/fixtures/phoenix/`); edge cases
  edit one field of a real capture and say so in the test name.
- **Fail closed.** If a fact is missing or stale, refuse with a reason rather than guess.
- **No secrets in the tree.** CI runs gitleaks over the full history.

## Commits and releases

Use [Conventional Commits](https://www.conventionalcommits.org/): `fix:` → patch, `feat:` → minor,
`feat!:` or `BREAKING CHANGE:` → major. `.github/workflows/release.yml` tags and publishes the GitHub release from them.

## Pull requests

Keep them small, describe the behaviour change, and include the test that would have failed before it.
