import { gatherFacts } from "../../src/phoenix/facts.mjs";
import { parsePolicy } from "../../src/policy.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixturePx, capturedAt } from "./fixtures.mjs";

export const OPEN = "fri-post-tsla-open"; // captured 2026-12-05 ~00:00 UTC: TSLA open (post-market), GOLD afterHours
export const pagePolicy = (over = {}) => parsePolicy(JSON.stringify({ ...JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "policies", "page.json"), "utf8")), ...over }));
export const factsOf = async (symbol, { label = OPEN, override, now } = {}) => gatherFacts(fixturePx(label, { override }), symbol, { now: () => now ?? capturedAt(label) });
