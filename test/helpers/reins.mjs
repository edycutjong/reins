import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReins } from "../../src/plan.mjs";
import { createPolicyStore } from "../../src/policy.mjs";
import { createJournal } from "../../src/journal.mjs";
import { fixturePx, capturedAt } from "./fixtures.mjs";
import { OPEN } from "./facts.mjs";

export const PAGE = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "policies", "page.json"), "utf8"));
// A Reins core on captured Phoenix data, a real policy FILE and a real journal file in a temp dir.
export const makeReins = ({ label = OPEN, policy = {}, override, fail, clock, ...rest } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "reins-test-"));
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ ...PAGE, ...policy }, null, 2));
  const t = { now: clock ?? capturedAt(label) };
  const now = () => t.now;
  const px = fixturePx(label, { override, fail });
  const journal = createJournal(join(dir, "journal.jsonl"), { now });
  // Tier B tests default to an EMPTY funded account (no open positions anywhere); tests that need exposure pass their own.
  if (rest.tierB && !rest.existingPositionUsd) rest.existingPositionUsd = async () => ({ longUsd: 0, shortUsd: 0, accountUsd: 0 });
  const reins = createReins({ px, policyStore: createPolicyStore(policyPath), journal, now, ...rest });
  return { reins, px, journal, policyPath, dir, t, advance: (ms) => { t.now = new Date(t.now.getTime() + ms); } };
};
