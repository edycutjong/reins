// public/receipts.json ← every Reins journal under evidence/agent-runs/ (the agent sessions' own rows), plus one
// "session" per run: the task the agent was given (verbatim from scripts/agent-run.sh), its client line, and its final
// message (verbatim from transcript.md). The full transcripts are copied to public/sessions/<run>.txt so the page can
// link them. Tier B signature rows join later.
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dirname, "..");
const dir = join(root, "evidence", "agent-runs");
const outDir = join(root, "public", "sessions");
mkdirSync(outDir, { recursive: true });

// scenario tasks, verbatim from the script that ran them
const runner = readFileSync(join(root, "scripts", "agent-run.sh"), "utf8");
const TASKS = Object.fromEntries([...runner.matchAll(/^\s*([\w|]+)\)\s+TASK='([^']+)'/gm)].flatMap((m) => m[1].split("|").map((k) => [k, m[2].replace(/^Task: /, "")])));
const scenarioOf = (run) => (run.includes("-") ? run.split("-").slice(1).join("-") : "sol");

const rows = [];
const sessions = [];
for (const d of readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const f = join(dir, d.name, "journal.jsonl");
  if (!existsSync(f)) continue;
  for (const l of readFileSync(f, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l);
    rows.push({ run: d.name, n: r.n, ts: r.ts, client: r.client, kind: r.kind, symbol: r.symbol, side: r.side, notionalUsd: r.notionalUsd, leverage: r.leverage, verdict: r.verdict,
      rules: (r.violations ?? []).map((v) => v.rule), status: r.status ?? null, tier: r.tier ?? "A", signature: r.signature ?? null });
  }
  const t = join(dir, d.name, "transcript.md");
  if (!existsSync(t)) continue;
  const md = readFileSync(t, "utf8");
  const final = md.match(/\*\*agent:\*\* ([\s\S]*?)\n\n- result: (.*)/);
  if (!final) { // a scripted client (no LLM): its own header says what it is; the steps are in the transcript
    sessions.push({ run: d.name, task: null, client: "scripted MCP client (not an LLM)", final: md.split("\n").slice(2).join("\n").split("\n\n")[0].trim(), result: null, transcript: `/sessions/${d.name}.txt` });
    writeFileSync(join(outDir, `${d.name}.txt`), md);
    continue;
  }
  sessions.push({
    run: d.name,
    task: TASKS[scenarioOf(d.name)] ?? null,
    client: md.match(/^- client: (.*)$/m)?.[1] ?? null,
    final: final ? final[1].trim() : null,
    result: final ? final[2].trim() : null,
    transcript: `/sessions/${d.name}.txt`,
  });
  writeFileSync(join(outDir, `${d.name}.txt`), md);
}
writeFileSync(join(root, "public", "receipts.json"), JSON.stringify({ generatedFrom: "evidence/agent-runs/*/{journal.jsonl,transcript.md} + scripts/agent-run.sh", sessions, rows }, null, 1) + "\n");
console.log(`receipts.json: ${sessions.length} sessions, ${rows.length} rows`);
