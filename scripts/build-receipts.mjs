// public/receipts.json ← every Reins journal under evidence/agent-runs/ (the agent sessions' own rows). Tier B signature rows join later.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dirname, "..");
const dir = join(root, "evidence", "agent-runs");
const rows = [];
for (const d of readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory())) {
  const f = join(dir, d.name, "journal.jsonl");
  if (!existsSync(f)) continue;
  for (const l of readFileSync(f, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l);
    rows.push({ run: d.name, n: r.n, ts: r.ts, client: r.client, kind: r.kind, symbol: r.symbol, side: r.side, notionalUsd: r.notionalUsd, leverage: r.leverage, verdict: r.verdict,
      rules: (r.violations ?? []).map((v) => v.rule), status: r.status ?? null, tier: r.tier ?? "A", signature: r.signature ?? null });
  }
}
writeFileSync(join(root, "public", "receipts.json"), JSON.stringify({ generatedFrom: "evidence/agent-runs/*/journal.jsonl", rows }, null, 1) + "\n");
console.log(`receipts.json: ${rows.length} rows`);
