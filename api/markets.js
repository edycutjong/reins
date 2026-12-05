// Vercel function → src/page.mjs (the same core the CLI and MCP server use).
import { markets, rateLimit } from "../src/page.mjs";

export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  res.setHeader("access-control-allow-origin", "*");
  if (req.method === "OPTIONS") { res.setHeader("access-control-allow-headers", "content-type"); return res.status(204).end(); }
  if (req.method !== "GET") { res.setHeader("allow", "GET"); return res.status(405).json({ error: "use GET" }); }
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "local";
  const rl = rateLimit(`markets:${ip}`, 30);
  if (!rl.ok) { res.setHeader("retry-after", rl.retryAfterSec); return res.status(429).json({ error: "rate limit: a per-minute cap per visitor (best effort, per instance); this protects Phoenix's own public rate limit", retryAfterSec: rl.retryAfterSec }); }
  let out;
  try { out = await markets(); } catch (e) { return res.status(400).json({ error: "bad request body", detail: e.message }); }
  // Public Phoenix data, identical for every visitor: the CDN shares one computation across judges so Phoenix's
  // ~1 request/s public limit is spent once per window, not once per page load. The page shows the data's fetchedAt.
  res.setHeader("cache-control", out.status === 200 ? "public, s-maxage=30, stale-while-revalidate=120" : "no-store");
  return res.status(out.status).json(out.body);
}
