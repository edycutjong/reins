// public/receipts.json ← every Reins journal under evidence/agent-runs/ (the agent sessions' own rows), plus one
// "session" per run: the task the agent was given (verbatim from scripts/agent-run.sh), its client line, and its final
// message (verbatim from transcript.md). The full transcripts are copied to public/sessions/<run>.txt so the page can
// link them. Tier B: the mainnet agent sessions (evidence/agent-runs/claude-mainnet*) and the scripted receipts runs
// (evidence/receipts/tierb-*/{journal.jsonl,transcript.json}) add rows that carry their Solana signature.
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dirname, "..");
const dir = join(root, "evidence", "agent-runs");
const outDir = join(root, "public", "sessions");
mkdirSync(outDir, { recursive: true });

// scenario tasks, verbatim from the script that ran them
const runner = readFileSync(join(root, "scripts", "agent-run.sh"), "utf8");
const TASKS = Object.fromEntries([...runner.matchAll(/^\s*([\w|]+)\)\s+TASK='([^']+)'/gm)].flatMap((m) => m[1].split("|").map((k) => [k, m[2].replace(/^Task: /, "")])));
// "claude-mainnet-fit-refused" → the longest scenario name that exists ("mainnet")
const scenarioOf = (run) => { const p = run.split("-").slice(1); for (let i = p.length; i > 0; i--) if (TASKS[p.slice(0, i).join("-")]) return p.slice(0, i).join("-"); return p.length ? p.join("-") : "sol"; };
const row = (run, r) => ({ run, n: r.n, ts: r.ts, client: r.client, kind: r.kind, action: r.action ?? (r.kind === "close" ? "close" : null), symbol: r.symbol, side: r.side, notionalUsd: r.notionalUsd, leverage: r.leverage, verdict: r.verdict ?? null,
  rules: (r.violations ?? []).map((v) => v.rule), status: r.status ?? null, tier: r.tier ?? "A", signature: r.signature ?? null, txStatus: r.txStatus ?? null });

const rows = [];
const sessions = [];
for (const d of readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const f = join(dir, d.name, "journal.jsonl");
  if (!existsSync(f)) continue;
  for (const l of readFileSync(f, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l);
    rows.push(row(d.name, r));
  }
  const t = join(dir, d.name, "transcript.md");
  if (!existsSync(t)) continue;
  const md = readFileSync(t, "utf8");
  const final = md.slice(Math.max(0, md.lastIndexOf("**agent:**"))).match(/\*\*agent:\*\* ([\s\S]*?)\n\n- result: (.*)/); // the LAST agent message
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
// Scripted Tier B receipts runs (not an LLM): every tool call is in transcript.json; the summary line is computed from it.
const rdir = join(root, "evidence", "receipts");
for (const run of (existsSync(rdir) ? readdirSync(rdir) : []).filter((x) => x.startsWith("tierb-")).sort()) {
  const jf = join(rdir, run, "journal.jsonl"), tf = join(rdir, run, "transcript.json");
  if (!existsSync(jf) || !existsSync(tf)) continue;
  for (const l of readFileSync(jf, "utf8").split("\n").filter(Boolean)) rows.push(row(run, JSON.parse(l)));
  const t = JSON.parse(readFileSync(tf, "utf8"));
  const placed = t.steps.filter((x) => x.result?.verdict === "placed").length, closed = t.steps.filter((x) => x.result?.verdict === "closed").length, refused = t.steps.filter((x) => x.result?.verdict === "refused").length;
  sessions.push({ run, task: null, client: t.client, final: `${t.steps.length} MCP tool calls on Solana mainnet: ${placed} open${placed === 1 ? "" : "s"}, ${closed} close${closed === 1 ? "" : "s"}, ${refused} refusals. Status: ${t.status}${t.why ? ` (${t.why})` : ""}.`, result: null, transcript: `https://github.com/edycutjong/reins/blob/main/evidence/receipts/${run}/transcript.json` });
}
writeFileSync(join(root, "public", "receipts.json"), JSON.stringify({ generatedFrom: "evidence/agent-runs/*/{journal.jsonl,transcript.md} + evidence/receipts/tierb-*/{journal.jsonl,transcript.json} + scripts/agent-run.sh", sessions, rows }, null, 1) + "\n");
console.log(`receipts.json: ${sessions.length} sessions, ${rows.length} rows`);
