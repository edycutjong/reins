# Property test: does it catch a broken rule? (mutation check, 2026-12-05)

`test/property.test.mjs`: fast-check, seed 20261205, 5,000 runs per property × 3 properties = 15,000 generated
order × policy cases over two captured real Phoenix states (8 markets each). 636 of the 5,000 soundness cases clear
(the generator reaches both sides). Unmodified code: 3 / 3 pass.

Each row loosens one rule in `src/rules/phoenix.mjs` by a small amount, runs the property file, then restores the file.

| Mutation (one at a time) | Property file |
|---|---|
| maxLeverage: refuse only above cap **+ 1×** | FAILS (caught) |
| maxNotionalUsd: refuse only above cap **× 1.1** | FAILS (caught) |
| minLiqDistancePct: refuse only below floor **− 2 %** | FAILS (caught) |
| dailyOrderCap: `>=` changed to **`>`** (off by one) | FAILS (caught) |
| maxSlippageBps: refuse only above cap **+ 5 bps** | FAILS (caught) |

5 / 5 mutations caught. An earlier, unweighted generator cleared only 11 of 1,000 cases and missed the leverage
mutation; the weighted generator in the file now is the one that catches all five.
