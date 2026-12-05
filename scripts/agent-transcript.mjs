// Turn a raw headless-agent event stream into judge-readable evidence: drop session-hook noise, scrub local paths,
// and render the tool conversation (what the agent called, what Reins answered) as transcript.md.
//   node scripts/agent-transcript.mjs <raw-events.jsonl> <outdir> <label> [workdir-to-scrub]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [raw, out, label = "agent", work = ""] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const here = join(import.meta.dirname, "..");
const scrub = (s) => s.split(here).join("<repo>").split(work || "\u0000").join("<run>").split(homedir()).join("~");
const events = readFileSync(raw, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { type: "raw", text: l }; } })
  .filter((e) => !(e.type === "system" && String(e.subtype ?? "").startsWith("hook_")));
writeFileSync(join(out, "events.jsonl"), events.map((e) => scrub(JSON.stringify(e))).join("\n") + "\n");

const J = (x) => { try { return JSON.stringify(JSON.parse(x), null, 2); } catch { return String(x); } };
const lines = [`# ${label}: agent session transcript`, "", "Raw event stream: `events.jsonl` (session-hook events removed, local paths scrubbed). Reins journal: `journal.jsonl`.", ""];
const text = (c) => (typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join(""));
for (const e of events) {
  if (e.type === "system" && e.subtype === "init") lines.push(`- client: Claude Code ${e.claude_code_version ?? ""}, model \`${e.model ?? "?"}\`; MCP servers: ${JSON.stringify((e.mcp_servers ?? []).map((m) => `${m.name}:${m.status}`))}`, "");
  if (e.type === "assistant") for (const c of e.message.content) {
    if (c.type === "text" && c.text.trim()) lines.push(`**agent:** ${scrub(c.text.trim())}`, "");
    if (c.type === "tool_use" && c.name.startsWith("mcp__")) lines.push(`**agent calls** \`${c.name.replace("mcp__reins__", "reins.")}\``, "```json", JSON.stringify(c.input), "```", "");
  }
  if (e.type === "user") for (const c of e.message.content ?? []) if (c.type === "tool_result") {
    const t = text(c.content);
    if (!t.trim() || t.includes("tool_reference")) continue;
    lines.push("**Reins answers**", "```json", scrub(J(t)), "```", "");
  }
  if (e.type === "result") lines.push(`- result: ${e.subtype}, ${e.num_turns} turns, ${Math.round((e.duration_ms ?? 0) / 100) / 10} s`, "");
}
writeFileSync(join(out, "transcript.md"), lines.join("\n"));
console.log(`wrote ${out}/transcript.md (${lines.length} lines)`);
