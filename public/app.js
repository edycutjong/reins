// Reins live page. Every verdict comes from POST /api/plan (the same core the CLI and MCP server run);
// nothing here decides, it only renders what the server returned.
const PHOENIX = "https://perp-api.phoenix.trade";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LABEL = {
  marketClosed: "market closed", minLiqDistancePct: "liquidation too close", maxLeverage: "leverage over limit", leverageTier: "over Phoenix leverage tier",
  earningsWindow: "earnings window", fundingAgainst: "funding against you", maxNotionalUsd: "position over cap", allowedMarkets: "market not allowed",
  closeTransitionSoon: "market closes soon", maxSlippageBps: "slippage too high", openInterestCap: "open interest cap", marketNotActive: "market not active",
  exchangeNotActive: "exchange not active", marginMode: "margin mode", belowLotSize: "below lot size", badInput: "bad input", planRate: "plans too fast",
};
const labelOf = (r) => LABEL[r] ?? r.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
const num = (x, d = 2) => (x == null || Number.isNaN(Number(x)) ? "—" : Number(x).toLocaleString("en-US", { maximumFractionDigits: d }));
const usd = (x) => `$${num(x)}`;
const utc = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? "" : d.toLocaleString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).replace(",", " ·").toUpperCase() + " UTC"; };
const when = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? "" : d.toLocaleString("en-GB", { timeZone: "UTC", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }) + " UTC"; };
const link = (path) => (path.startsWith("/v1/") ? `<a class="mono" href="${PHOENIX}${esc(path)}" target="_blank" rel="noopener">${esc(path)}</a>` : `<span class="mono">${esc(path)}</span>`);

let order = { symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 };
let override = {};
let presetPolicy = null;
let seq = 0, timer = 0, lastResult = null;

const setBusy = (b) => { $("hero-btn").disabled = b; $("ticket").setAttribute("aria-busy", String(b)); };

function readOrder() {
  order = { symbol: $("symbol").value, side: $("side-short").classList.contains("on") ? "short" : "long", notionalUsd: Number($("notional").value), leverage: Number($("leverage").value) };
  return order;
}
function writeOrder(o) {
  order = { ...o };
  if (![...$("symbol").options].some((x) => x.value === o.symbol)) $("symbol").add(new Option(o.symbol, o.symbol));
  $("symbol").value = o.symbol;
  $("notional").value = o.notionalUsd; $("leverage").value = o.leverage;
  const long = o.side === "long";
  $("side-long").classList.toggle("on", long); $("side-short").classList.toggle("on", !long);
  $("side-long").setAttribute("aria-pressed", String(long)); $("side-short").setAttribute("aria-pressed", String(!long));
  renderMargin();
}
function renderMargin() {
  const n = Number($("notional").value), l = Number($("leverage").value);
  $("margin").textContent = n > 0 && l > 0 ? `hypothetical isolated margin ${usd(n / l)} (= ${usd(n)} ÷ ${num(l, 2)}×) — no account is needed or touched` : "enter a size and a leverage";
}

async function api(path, init) {
  const r = await fetch(path, init);
  let body = null;
  try { body = await r.json(); } catch { /* non-JSON error page */ }
  return { ok: r.ok, status: r.status, body };
}

function stampHtml(res) {
  const text = res.stamp ?? (res.verdict === "no_verdict" ? "No verdict · Phoenix unreachable" : "Refused"); // text comes from the server's verdict (src/labels.mjs)
  return [text, res.verdict === "cleared" ? "cleared" : res.verdict === "no_verdict" || res.refused_by === "reins-unavailable" ? "none" : ""];
}
function showStamp(text, cls) {
  const el = $("stamp");
  el.className = `stamp ${cls}`;
  el.textContent = text;
  void el.offsetWidth;
  el.classList.add("land");
}

function renderWhy(res) {
  const v = res.violations ?? [];
  const bad = new Set(v.map((x) => x.rule));
  let html = "";
  for (const x of v) {
    html += `<div class="rule fail"><span class="st">REFUSED</span> · <span class="rn">${esc(x.rule)}</span><p>${esc(x.detail ?? "")}</p>
      <span class="src">${x.source ? link(x.source) + " · " : ""}${esc(x.field ?? "")} = ${esc(x.value)} · limit ${esc(x.limit)}</span></div>`;
  }
  const c = res.card, pol = res.policyApplied ?? presetPolicy;
  if (c && pol) {
    const pass = [];
    if (!bad.has("minLiqDistancePct")) pass.push(["minLiqDistancePct", `liquidation ${num(c.liquidation.distancePct)} % away (floor ${pol.minLiqDistancePct} %)`, c.liquidation.source]);
    if (!bad.has("maxLeverage") && !bad.has("leverageTier")) pass.push(["maxLeverage", `${num(c.leverage, 2)}× (your cap ${pol.maxLeverage}×, Phoenix tier ${c.phoenixTier.maxLeverage}×)`, "/v1/view/exchange/market/" + c.symbol, "leverageTiers"]);
    if (!bad.has("marketClosed")) pass.push(["marketClosed", c.calendar?.configured ? `calendar ${c.calendar.calendarId}: ${c.calendar.currentState}` : "no Phoenix calendar for this market: trades 24/7", "/v1/market/" + c.symbol + "/next-market-calendar-transition", c.calendar?.configured ? "currentState" : "HTTP 404 market_calendar_not_configured is Phoenix's answer for a 24/7 market", !c.calendar?.configured]);
    if (!bad.has("fundingAgainst") && c.funding) pass.push(["fundingAgainst", `funding ${num(c.funding.annualisedPct)} %/yr, ${c.funding.payer} (limit ${pol.maxAnnualisedFundingAgainstPct} %/yr against you)`, "/v1/funding/" + c.symbol + "/rates", "rates[-1].fundingRatePercentage"]);
    for (const [r, t, s, f, plain] of pass) html += `<div class="rule pass"><span class="st">PASS</span> · <span class="rn">${esc(r)}</span><p>${esc(t)}</p><span class="src">${plain || !s.startsWith("/v1/") ? `<span class="mono">${esc(s)}</span>` : link(s)}${f ? ` · ${esc(f)}` : ""}</span></div>`;
  }
  if (!html) html = `<p class="muted">${res.verdict === "no_verdict" ? esc(res.note ?? "") : "No rule trace for this result."}</p>`;
  $("why").innerHTML = html;
  const src = c?.sources ?? [];
  $("sources").innerHTML = src.length
    ? `<table><thead><tr><th>endpoint</th><th>HTTP</th><th>ms</th><th>fetchedAt (UTC)</th></tr></thead><tbody>${src.map((s) => `<tr><td>${s.status === 200 ? link(s.endpoint) : `<span class="mono">${esc(s.endpoint)}</span>`}<br><span class="muted">${esc((s.fields ?? []).join(", "))}</span></td><td>${esc(s.status)}</td><td>${esc(s.ms)}</td><td>${esc(s.fetchedAt)}</td></tr>`).join("")}</tbody></table>`
    : `<p class="muted">No Phoenix trace on this result.</p>`;
}

function fitOption(o) {
  const chg = (k) => (o[k] !== order[k] || (k === "symbol" && o.symbol !== order.symbol) ? " chg" : "");
  return `<div class="opt" data-o='${esc(JSON.stringify({ symbol: o.symbol, side: o.side, notionalUsd: o.notionalUsd, leverage: o.leverage }))}'>
    <div class="f${chg("symbol")}"><small>Symbol</small><span class="mono">${esc(o.symbol)}</span></div>
    <div class="f"><small>Side</small><span class="mono">${o.side === "long" ? "BUY" : "SELL"}</span></div>
    <div class="f${chg("notionalUsd")}"><small>Size</small><span class="mono">${usd(o.notionalUsd)}</span></div>
    <div class="f${chg("leverage")}"><small>Lev</small><span class="mono">${num(o.leverage, 2)}×</span></div>
    <button type="button" class="replan">Re-plan with this</button>
    <p class="meta mono">${esc(o.strategy)} · liquidation ≈ ${num(o.check?.liqDistancePct)} % away · slippage ${num(o.check?.slippageBps)} bps · live</p></div>`;
}
function renderCounter(res) {
  const box = $("counter");
  const fits = res.fits, opts = fits?.options ?? [];
  if (res.verdict !== "refused" || !fits) { box.hidden = true; return; }
  let html = "";
  if (opts.length) html += `<span class="mini">Cleared</span><p class="why-fit">${esc(fits.note ?? "")}</p>` + opts.map(fitOption).join("");
  else html += `<p class="why-fit">${esc(fits.note ?? "Nothing in range clears this ticket right now.")}</p>`;
  if (fits.sameMarketAt) html += `<p class="meta mono muted">${esc(fits.sameMarketAt.symbol)} itself: ${esc(fits.sameMarketAt.state)} from ${esc(when(fits.sameMarketAt.utc))}</p>`;
  $("counter-body").innerHTML = html;
  box.hidden = false;
  box.classList.remove("slide"); void box.offsetWidth; box.classList.add("slide");
}

function renderPolicy(pol) {
  if (!pol) return;
  presetPolicy ??= pol;
  const p = pol;
  $("policy-text").innerHTML = `Policy${Object.keys(override).length ? " (your edits, this session)" : " (bundled preset)"}: <b class="mono">max ${p.maxLeverage}×</b> · <b class="mono">liquidation ≥ ${p.minLiqDistancePct} %</b> · <b class="mono">funding against ≤ ${p.maxAnnualisedFundingAgainstPct} %/yr</b> · <b class="mono">position ≤ ${usd(p.maxNotionalUsd)}</b> · <b class="mono">earnings window ${p.earningsWindowDays} d</b> · closed markets ${p.blockWhenMarketClosed ? "blocked" : "allowed"}`;
  const f = $("policy-drawer");
  for (const k of ["maxLeverage", "maxNotionalUsd", "minLiqDistancePct", "maxAnnualisedFundingAgainstPct", "earningsWindowDays"]) f.elements[k].value = p[k];
  f.elements.blockWhenMarketClosed.checked = p.blockWhenMarketClosed;
}

function render(res, o) {
  lastResult = res;
  const [text, cls] = stampHtml(res);
  showStamp(text, cls);
  const c = res.card;
  $("t-meta").textContent = `${res.journalRow ? `№ ${String(res.journalRow).padStart(4, "0")} · ` : ""}${utc(c?.fetchedAt ?? new Date().toISOString())}`;
  let reason = "";
  if (res.verdict === "cleared") reason = `<p>Every rule passed on live Phoenix data. A plan id was issued (<span class="mono">${esc((res.plan_id ?? "").slice(0, 8))}…</span>, valid ${esc(res.ttlSec)} s); a real agent would now call <span class="mono">place_order</span>, which re-checks against fresh data first.</p>`;
  else if (res.verdict === "no_verdict") reason = `<p>${esc(res.note ?? "")}</p><p class="mono">${esc(res.detail ?? "")}</p>`;
  else reason = (res.violations ?? []).map((v) => `<p>${esc(v.detail ?? v.rule)}</p>`).join("") + (res.violations?.[0]?.utcNextTransition ? `<p class="mono">next-market-calendar-transition.utcNextTransition = ${esc(res.violations[0].utcNextTransition)} (${esc(when(res.violations[0].utcNextTransition))})</p>` : "");
  $("reason").innerHTML = reason;
  renderWhy(res);
  renderCounter(res);
  renderPolicy(res.policyApplied);
  if (c) {
    const l = c.liquidation;
    $("tierline").textContent = `Tier A · live Phoenix data · hypothetical ${usd(c.marginUsd)} margin (= ${usd(c.notionalUsd)} ÷ ${num(c.leverage, 2)}×) · liquidation ${num(l.distancePct)} % away = ${l.source}`;
    $("tierline").dataset.at = c.fetchedAt;
  } else { $("tierline").textContent = "Tier A · live Phoenix data · hypothetical account"; delete $("tierline").dataset.at; }
  tickAge();
  $("tier-badge").classList.toggle("warn", res.verdict === "no_verdict");
  $("tier-badge").textContent = res.verdict === "no_verdict" ? "Phoenix unreachable" : "Live · mainnet data";
}

async function plan() {
  const mine = ++seq;
  const o = readOrder();
  renderMargin();
  if (!(o.notionalUsd > 0) || !(o.leverage > 0)) { showStamp("Enter a size and leverage", "none"); return; }
  showStamp("Checking Phoenix…", "skeleton");
  const r = await api("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...o, ...(Object.keys(override).length ? { policy: override } : {}) }) });
  if (mine !== seq) return; // a newer edit superseded this one
  if (r.status === 429) { showStamp("Slow down · rate limit", "none"); $("reason").innerHTML = `<p>${esc(r.body?.error ?? "rate limited")}. Try again in ${esc(r.body?.retryAfterSec ?? "a few")} s.</p>`; return; }
  if (!r.body || (!r.ok && !r.body.verdict)) { render({ verdict: "no_verdict", note: "The Reins function did not answer.", detail: `HTTP ${r.status}` }, o); return; }
  render(r.body, o);
}
const schedule = () => { clearTimeout(timer); timer = setTimeout(plan, 300); };

function fillMarkets(list) {
  const sel = $("symbol"), cur = sel.value;
  const groups = { crypto: [], equity: [], commodity: [], fx: [], other: [] };
  for (const m of list) (groups[m.kind] ?? groups.other).push(m);
  sel.innerHTML = "";
  for (const [k, arr] of Object.entries(groups)) {
    if (!arr.length) continue;
    const og = document.createElement("optgroup"); og.label = k === "fx" ? "FX" : k[0].toUpperCase() + k.slice(1);
    for (const m of arr.sort((a, b) => a.symbol.localeCompare(b.symbol))) {
      const closed = m.calendarId && m.calendarState !== "open" && m.calendarState !== "unknown";
      og.append(new Option(`${m.symbol}${closed ? " · closed" : ""}${m.marketStatus !== "active" ? ` · ${m.marketStatus}` : ""}`, m.symbol));
    }
    sel.append(og);
  }
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

async function hero() {
  setBusy(true);
  showStamp("Checking Phoenix…", "skeleton");
  const r = await api("/api/hero");
  setBusy(false);
  if (!r.body?.result) { render({ verdict: "no_verdict", note: "The hero case needs live Phoenix data and Phoenix did not answer.", detail: r.body?.detail ?? `HTTP ${r.status}` }, order); return; }
  const h = r.body;
  seq++;
  writeOrder(h.order);
  render({ ...h.result, policyApplied: h.policyApplied }, h.order);
  $("hero-hint").textContent = h.rung === 1
    ? `Live right now: ${h.why}.`
    : `No Phoenix market is closed right now, so this is the next refusal on the ladder (rung ${h.rung}): ${h.why}.${h.rung1Returns ? ` The market-closed case returns ${when(h.rung1Returns)}.` : ""}`;
}

// "data read N s ago": the shared hero verdict can be up to ~20 s old (CDN), a typed order is read fresh; the age is always shown
function tickAge() {
  const el = $("age"), at = $("tierline").dataset.at;
  if (!at) { el.textContent = ""; return; }
  const s = Math.max(0, Math.round((Date.now() - new Date(at)) / 1000));
  el.textContent = `Phoenix data read ${s} s ago (${utc(at)})`;
}
setInterval(tickAge, 1000);

// events
for (const id of ["notional", "leverage"]) $(id).addEventListener("input", () => { renderMargin(); schedule(); });
$("symbol").addEventListener("change", schedule);
for (const [id, other] of [["side-long", "side-short"], ["side-short", "side-long"]]) $(id).addEventListener("click", () => {
  $(id).classList.add("on"); $(other).classList.remove("on");
  $(id).setAttribute("aria-pressed", "true"); $(other).setAttribute("aria-pressed", "false"); schedule();
});
$("ticket").addEventListener("submit", (e) => { e.preventDefault(); plan(); });
$("hero-btn").addEventListener("click", hero);
$("counter").addEventListener("click", (e) => {
  const b = e.target.closest(".replan"); if (!b) return;
  writeOrder(JSON.parse(b.closest(".opt").dataset.o)); plan();
});
$("policy-edit").addEventListener("click", () => { const d = $("policy-drawer"); d.hidden = !d.hidden; $("policy-edit").setAttribute("aria-expanded", String(!d.hidden)); });
$("policy-apply").addEventListener("click", () => {
  const f = $("policy-drawer").elements, o = {};
  for (const k of ["maxLeverage", "maxNotionalUsd", "minLiqDistancePct", "maxAnnualisedFundingAgainstPct", "earningsWindowDays"]) {
    const v = Number(f[k].value); if (f[k].value !== "" && !Number.isNaN(v) && v !== presetPolicy?.[k]) o[k] = v;
  }
  if (f.blockWhenMarketClosed.checked !== presetPolicy?.blockWhenMarketClosed) o.blockWhenMarketClosed = f.blockWhenMarketClosed.checked;
  override = o; plan();
});
$("policy-reset").addEventListener("click", () => { override = {}; plan(); });

// cold load: the verdict on the first screen comes from /api/hero (one call), the picker from /api/markets in parallel
(async () => {
  setBusy(true);
  const [m] = await Promise.all([api("/api/markets"), hero()]);
  if (m.body?.markets) fillMarkets(m.body.markets);
  if (order.symbol) writeOrder(order);
  window.__reinsReady = true;
})();
