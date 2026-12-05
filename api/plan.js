// Vercel function → src/page.mjs (the same core the CLI and MCP server use).
import { plan, rateLimit } from "../src/page.mjs";

export const config = { maxDuration: 30 };

// curl -d without a content-type arrives urlencoded: the JSON text is then the single key. Accept JSON either way.
const parseBody = (b) => {
  if (typeof b === "string") return JSON.parse(b || "{}");
  const keys = b && typeof b === "object" ? Object.keys(b) : [];
  if (keys.length === 1 && b[keys[0]] === "" && keys[0].trim().startsWith("{")) return JSON.parse(keys[0]);
  return b ?? {};
};

export default async function handler(req, res) {
  res.setHeader("access-control-allow-origin", "*");
  if (req.method === "OPTIONS") { res.setHeader("access-control-allow-headers", "content-type"); return res.status(204).end(); }
  if (req.method !== "POST") { res.setHeader("allow", "POST"); return res.status(405).json({ error: "use POST" }); }
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "local";
  const rl = rateLimit(`plan:${ip}`, 60);
  if (!rl.ok) { res.setHeader("retry-after", rl.retryAfterSec); return res.status(429).json({ error: "rate limit: a per-minute cap per visitor (best effort, per instance); this protects Phoenix's own public rate limit", retryAfterSec: rl.retryAfterSec }); }
  let out;
  try { out = await plan(parseBody(req.body)); } catch (e) { return res.status(400).json({ error: "bad request body", detail: e.message }); }
  res.setHeader("cache-control", "no-store");
  return res.status(out.status).json(out.body);
}
