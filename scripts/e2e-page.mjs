// Stage 4 E2E: the keyless live page as a judge opens it (no wallet, no key, real Phoenix mainnet data behind /api).
//   node scripts/e2e-page.mjs [base-url=https://reins.edycu.dev]   exit 0 = all checks pass
// Needs the `playwright` package (CI installs it with --no-save; locally set PLAYWRIGHT_FROM to a dir that has it).
import { createRequire } from "node:module";
const base = (process.argv[2] ?? "https://reins.edycu.dev").replace(/\/$/, "");
const { chromium } = await import("playwright").catch(() => createRequire(process.env.PLAYWRIGHT_FROM ?? import.meta.url)("playwright"));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };

const browser = await chromium.launch();
try {
  // 1. The page loads, renders a verdict from live data, and logs no errors.
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  const res = await page.goto(`${base}/?e2e=${Date.now()}`, { waitUntil: "domcontentloaded" });
  check("GET / → 200", res?.status() === 200, `status ${res?.status()}`);
  check("title names Reins", /Reins/.test(await page.title()));
  const stamp = page.locator(".stamp").first();
  // the stamp starts as a "Checking Phoenix…" skeleton; wait for the live verdict (Phoenix allows ~1 req/s per IP)
  await page.waitForFunction(() => { const s = document.querySelector(".stamp"); return s && !s.classList.contains("skeleton") && !/checking/i.test(s.textContent); }, null, { timeout: 60_000 }).catch(() => {});
  await page.waitForFunction(() => !/^Reading Phoenix/.test(document.querySelector("#tier-badge")?.textContent?.trim() ?? ""), null, { timeout: 30_000 }).catch(() => {});
  const stampText = ((await stamp.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
  check("a verdict stamp renders from live data", /refused|cleared|fits/i.test(stampText), stampText.slice(0, 60));
  const badge = ((await page.locator("#tier-badge").textContent().catch(() => "")) ?? "").trim();
  check("status badge left its loading state", badge !== "" && !/^Reading Phoenix/.test(badge), badge.slice(0, 60));
  check("no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));

  // 2. The serverless API answers keylessly with JSON (same modules as the CLI and MCP server).
  const api = await ctx.request.get(`${base}/api/markets`);
  const body = api.ok() ? await api.json().catch(() => null) : null;
  check("GET /api/markets → 200 JSON", api.status() === 200 && body !== null, `status ${api.status()}`);

  // 3. The receipts page is reachable without auth.
  const r = await ctx.request.get(`${base}/receipts`);
  check("GET /receipts → 200", r.status() === 200, `status ${r.status()}`);

  const ar = await ctx.request.get(`${base}/architecture`);
  check("GET /architecture → 200 (the README diagram opens it)", ar.status() === 200 && /THE AGENT ASKS/i.test(await ar.text()), `status ${ar.status()}`);

  // 3b. The judge page: no credentials, no session, the claim sentence present, and its live verdict resolves.
  const jctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const jp = await jctx.newPage();
  const jr = await jp.goto(`${base}/judge?e2e=${Date.now()}`, { waitUntil: "domcontentloaded" });
  check("GET /judge → 200 with no session", jr?.status() === 200 && (await jctx.cookies()).length === 0, `status ${jr?.status()}`);
  check("/judge states the claim", /set by you and not editable through any Reins tool/.test(await jp.textContent("main")));
  await jp.waitForFunction(() => !/Checking/.test(document.getElementById("now-stamp")?.textContent ?? "Checking"), null, { timeout: 60_000 }).catch(() => {});
  const js = ((await jp.textContent("#now-stamp").catch(() => "")) ?? "").trim();
  check("/judge live verdict resolves", /refused|cleared/i.test(js), js.slice(0, 60));

  // 4. Responsive: no horizontal overflow; nav edges line up with the content column.
  for (const w of [375, 768, 1440, 1920]) {
    const p = await (await browser.newContext({ viewport: { width: w, height: 800 } })).newPage();
    await p.goto(`${base}/?e2e=${Date.now()}`, { waitUntil: "domcontentloaded" });
    const m = await p.evaluate(() => {
      const pg = document.querySelector(".page"), cs = getComputedStyle(pg), pr = pg.getBoundingClientRect();
      return { overflow: document.documentElement.scrollWidth > innerWidth,
        brandL: Math.round(document.querySelector(".top .brand").getBoundingClientRect().left),
        contentL: Math.round(pr.left + parseFloat(cs.paddingLeft)) };
    });
    check(`${w}px: no horizontal overflow, nav aligned with content`, !m.overflow && m.brandL === m.contentL, JSON.stringify(m));
  }
} finally { await browser.close(); }
const failed = results.filter((x) => !x.ok).length;
console.log(`${results.length - failed}/${results.length} checks pass against ${base}`);
process.exit(failed ? 1 : 0);
