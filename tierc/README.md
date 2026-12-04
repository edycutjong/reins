# tierc — Tier C: cleared plans executed on Phoenix's real programs, locally (LiteSVM)

**Label: LOCAL SIMULATION.** Nothing here touches mainnet. Signatures printed by this harness exist only inside the local VM.

`phoenix-rise-litesvm-test` 0.17.0 loads Phoenix's deployed mainnet programs (Eternal, Ember, Hawkeye, Flight, Flicker —
downloaded over RPC when `PHOENIX_MAINNET_BPF_PROGRAMS=1`, cached in `target/`) into LiteSVM. A plan that Reins cleared
(JSON) is placed as a real Phoenix instruction; the fill, position and Hawkeye liquidation price are read back.

```sh
PHOENIX_MAINNET_BPF_PROGRAMS=1 RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1 cargo test -- --nocapture --test-threads=1
# one plan in, one JSON line out (exit 0 = filled, 2 = rejected by Phoenix or by the harness):
PHOENIX_MAINNET_BPF_PROGRAMS=1 cargo run --quiet --example execute_plan -- plans/sol-long-isolated.json
```

What is NOT realistic: the mark price comes from the plan (not an oracle), liquidity is a synthetic pool around it, and
market parameters are the fixture's defaults (not mainnet SOL's tiers, fees or funding).
