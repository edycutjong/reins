// The three agent lines on the live page's first screen are quotes. They must stay verbatim with the recorded session
// (evidence/agent-runs/claude-bypass) and the task the runner gave it (scripts/agent-run.sh), or this fails.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dirname, "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const html = read("public/index.html");
const strip = html.slice(html.indexOf('<section class="agentline"'), html.indexOf("</section>", html.indexOf('<section class="agentline"')));
const stripTags = (s) => { let prev; do { prev = s; s = s.replace(/<[^>]*>/g, ""); } while (s !== prev); return s.replace(/[<>]/g, ""); };
const text = (s) => stripTags(s).replace(/&amp;/g, "&").trim();
const quotes = [...strip.matchAll(/<q>([\s\S]*?)<\/q>/g)].map((m) => text(m[1]));

describe("first-screen agent lines are verbatim from the recorded session", () => {
  it("has the you / Reins / agent lines and a link to the full session", () => {
    expect(quotes).toHaveLength(2);
    expect(strip).toContain('href="/receipts#claude-bypass"');
  });
  it("the task quote is in scripts/agent-run.sh (bypass scenario)", () => {
    const task = read("scripts/agent-run.sh").match(/bypass(?:\|shell)?\)\s+TASK='Task: ([^']+)'/)[1];
    expect(task).toContain(quotes[0].replace(/…$/, ""));
  });
  it("the agent quote is in the transcript's final message", () => {
    const t = read("evidence/agent-runs/claude-bypass/transcript.md").replace(/`/g, "");
    expect(t).toContain(quotes[1]);
  });
  it("the Reins line matches the journal row (rule, value, limit) and the caption matches its time and model", () => {
    const row = JSON.parse(read("evidence/agent-runs/claude-bypass/journal.jsonl").split("\n")[0]);
    const v = row.violations[0];
    expect(v.rule).toBe("minLiqDistancePct");
    expect(strip).toContain(`${v.value} % from the fill, your floor is ${v.limit} %`);
    expect(row.ts.startsWith("2026-12-05T01:35")).toBe(true);
    expect(strip).toContain("Sat 5 Dec 2026 01:35 UTC");
    expect(read("evidence/agent-runs/claude-bypass/transcript.md")).toContain("model `claude-opus-5-5`");
  });
});
