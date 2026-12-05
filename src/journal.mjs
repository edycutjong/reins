// Append-only JSONL journal of every plan, refusal and placement: ~/.reins/journal.jsonl ($REINS_JOURNAL).
// Row: { n, ts, kind: plan|refusal|place|close|exchange_error|error, client, symbol, side, notionalUsd, leverage,
//        verdict, violations[], fits, plan_id, signature, slot, txStatus, sent, tier, policyHash, sources[] }
import { appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { reinsHome } from "./policy.mjs";

const big = (_, x) => (typeof x === "bigint" ? x.toString() : x);

// The daily cap counts every opening transaction Reins SENT today (UTC) — including ones that failed on chain
// and ones whose send status is unknown. A would-place (no funded account) row is not a send.
const countsTowardCap = (e) => e.kind === "place" && (e.sent === true || e.sent === "unknown");
const today = (now) => now.toISOString().slice(0, 10);

export const createJournal = (path = process.env.REINS_JOURNAL ?? join(reinsHome(), "journal.jsonl"), { now = () => new Date() } = {}) => {
  // A corrupt line fails closed (the daily cap cannot be counted), with a message that says where.
  const read = () => {
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").flatMap((l, i) => {
      if (!l.trim()) return [];
      try {
        return [JSON.parse(l)];
      } catch {
        throw new Error(`journal ${path} line ${i + 1} is not valid JSON; move the file aside or fix that line`);
      }
    });
  };
  const append = (entry) => {
    mkdirSync(dirname(path), { recursive: true });
    // Numbered from the file each time, so a CLI and an MCP server writing the same journal do not reuse numbers.
    const n = read().reduce((m, e) => Math.max(m, e.n ?? 0), 0) + 1;
    const row = { n, ts: now().toISOString(), ...entry };
    appendFileSync(path, JSON.stringify(row, big) + "\n");
    return row;
  };
  const ordersToday = (at = now()) => read().filter((e) => e.ts?.startsWith(today(at)) && countsTowardCap(e)).length;
  return { path, append, read, ordersToday };
};

// Same interface, in memory (keyless page, tests). Nothing persists.
export const memoryJournal = ({ now = () => new Date() } = {}) => {
  const rows = [];
  return {
    path: "(memory)",
    append: (entry) => { const row = { n: rows.length + 1, ts: now().toISOString(), ...entry }; rows.push(row); return row; },
    read: () => rows.slice(),
    ordersToday: (at = now()) => rows.filter((e) => e.ts.startsWith(today(at)) && countsTowardCap(e)).length,
  };
};
