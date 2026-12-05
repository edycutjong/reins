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
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n) => String(n).padStart(2, "0");
const utc = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? "" : `${DAY[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`; };
const when = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? "" : `${DAY[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`; };
const link = (path) => (path.startsWith("/v1/") ? `<a class="mono" href="${PHOENIX}${esc(path)}" target="_blank" rel="noopener">${esc(path)}</a>` : `<span class="mono">${esc(path)}</span>`);

let order = { symbol: "TSLA", side: "long", notionalUsd: 250, leverage: 5 };
let override = {};
let presetPolicy = null;
let seq = 0, timer = 0, lastResult = null;

let busy = false;
const setBusy = (b) => { busy = b; $("hero-btn").setAttribute("aria-disabled", String(b)); $("ticket").setAttribute("aria-busy", String(b)); };

// Nothing from a previous verdict may stay on screen while a new one is pending or has failed ("never a cached verdict").
function clearVerdict() {
  $("reason").innerHTML = ""; $("why").innerHTML = ""; $("sources").innerHTML = ""; $("counter").hidden = true; $("counter-body").innerHTML = "";
  $("tierline").textContent = ""; delete $("tierline").dataset.at; $("age").textContent = ""; $("announce").textContent = "";
  $("t-meta").textContent = ""; $("hero-hint").textContent = "";
  unpend();
  setBadge("Reading Phoenix…", false);
}
// A typed edit dims the previous verdict (it is replaced the moment the new one arrives); failures clear it outright.
const PEND = ["reason", "why", "counter", "tierline", "age", "hero-hint"];
const markPending = () => PEND.forEach((id) => $(id).classList.add("pending"));
const unpend = () => PEND.forEach((id) => $(id).classList.remove("pending"));
function setBadge(text, warn) { const b = $("tier-badge"); b.textContent = text; b.classList.toggle("warn", warn); }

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
  let r;
  try { r = await fetch(path, init); } catch { return { ok: false, status: 0, body: null }; } // offline / DNS: surfaces as no-verdict, never a stuck spinner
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
  el.innerHTML = String(text).split(" · ").map((p) => `<span class="sp">${esc(p)}</span>`).join('<span class="sep"> · </span>');
  fitStamp();
  if (cls === "skeleton") return;
  void el.offsetWidth;
  el.classList.add("land");
  const t = $("ticket"); t.classList.remove("thump"); void t.offsetWidth; t.classList.add("thump");
}

// an ISO time never breaks across lines ("2026-12-" / "07T01:00:00Z"); input is already escaped
const nowrapIso = (h) => h.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, (m) => `<span class="nw">${m}</span>`);
// a stamp too wide for one line stacks its parts instead of stranding a "REFUSED ·" at a line end
function fitStamp() {
  const el = $("stamp"), sp = el.querySelectorAll(".sp");
  el.classList.remove("stacked");
  if (sp.length > 1 && sp[sp.length - 1].offsetTop > sp[0].offsetTop + 2) el.classList.add("stacked");
}
let fitTimer = 0;
addEventListener("resize", () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitStamp, 120); });
function renderWhy(res) {
  const v = res.violations ?? [];
  const bad = new Set(v.map((x) => x.rule));
  let html = "";
  for (const x of v) {
    html += `<div class="rule fail"><span class="st">REFUSED</span> · <span class="rn">${esc(x.rule)}</span><p>${nowrapIso(esc(x.detail ?? ""))}</p>
      <span class="src">${x.rule === "minLiqDistancePct" && x.liqPriceUsd != null ? `liquidation ${esc(usd(x.liqPriceUsd))} · ${esc(num(x.value))} % from fill · floor ${esc(x.limit)} % · ${esc(x.source ?? "")}` : `${x.source ? link(x.source) + " · " : ""}${esc(x.field ?? "")} = ${esc(x.value)} · limit ${esc(x.limit)}`}</span></div>`;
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
    <p class="meta mono">${esc(o.differentAsset ? o.strategy.replace(/^different asset, /, "") : o.strategy)} · liquidation ≈ ${num(o.check?.liqDistancePct)} % away (estimate) · slippage ≈ ${num(o.check?.slippageBps)} bps (estimated from Phoenix's visible book)</p></div>`;
}
function sameBetHtml(b) {
  const what = `${esc(b.symbol)} ${b.side === "long" ? "BUY" : "SELL"} ${usd(b.notionalUsd)} at ${num(b.leverage, 2)}×`;
  const after = b.when === "calendar" ? `after Phoenix reopens it, ${esc(when(b.after))}` : `after it reports earnings (${esc(b.after)})`;
  return `<div class="samebet"><span class="mini plain">Your bet</span><p class="why-fit"><b>${what}</b>, the same ticket, ${after}. Reins does not queue orders: plan it again then and every rule runs on fresh data.</p></div>`;
}
const checkedShare = (n, of) => n !== of ? `${n} of the ${of} markets checked` : of === 1 ? "The one market checked" : of === 2 ? "Both markets checked" : `All ${of} markets checked`;
function renderCounter(res) {
  const box = $("counter");
  const fits = res.fits, opts = fits?.options ?? [];
  if (res.verdict !== "refused" || !fits) { box.hidden = true; return; }
  let html = "";
  if (fits.sameBet) html += sameBetHtml(fits.sameBet);
  const other = opts.filter((o) => o.differentAsset), same = opts.filter((o) => !o.differentAsset);
  if (same.length) html += `<span class="mini">Cleared</span><p class="why-fit">${esc(fits.note ?? "")}</p>` + same.map(fitOption).join("");
  if (other.length) {
    const at = other[0]?.factsFetchedAt ? `, Phoenix data read ${utc(other[0].factsFetchedAt)}` : "";
    html += `<div class="otherasset"><span class="mini plain">Different asset · your call</span><p class="why-fit">A different asset is a different bet. ${checkedShare(other.length, fits.checked?.length ?? other.length)} (of ${fits.checkedOf ?? "–"} active) ${other.length === 1 ? "takes" : "take"} this ticket under your rules ${res.replay ? "in the recording" : "right now"}${at}.</p>` + other.map(fitOption).join("") + `</div>`;
  }
  if (!opts.length && !fits.sameBet) html += `<p class="why-fit">${esc(fits.reason ?? fits.note ?? "Nothing in range cleared this ticket at the time of the read.")}</p>`;
  $("counter-body").innerHTML = html;
  box.hidden = false;
  box.classList.remove("slide"); void box.offsetWidth; box.classList.add("slide");
}

function renderPolicy(pol) {
  if (!pol) return;
  presetPolicy ??= pol;
  const p = pol;
  const pair = (k, v) => `<span class="pair">${k} <b class="mono">${esc(v)}</b></span>`;
  $("policy-text").innerHTML = `<span class="pol-h">Policy (${Object.keys(override).length ? "your edits, this page view" : "bundled preset"})</span> ${pair("max leverage", p.maxLeverage + "×")}${pair("liquidation at least", p.minLiqDistancePct + " %")}${pair("funding against, at most", p.maxAnnualisedFundingAgainstPct + " %/yr")}${pair("position at most", usd(p.maxNotionalUsd))}${pair("earnings window", p.earningsWindowDays + " d")}${pair("closed markets", p.blockWhenMarketClosed ? "blocked" : "allowed")}<span class="pol-note">Edits here change this demo only. The policy your agent is held to is a file no agent tool can write.</span>`;
  const f = $("policy-drawer");
  for (const k of ["maxLeverage", "maxNotionalUsd", "minLiqDistancePct", "maxAnnualisedFundingAgainstPct", "earningsWindowDays"]) f.elements[k].value = p[k];
  f.elements.blockWhenMarketClosed.checked = p.blockWhenMarketClosed;
}

// One plain line on the ticket; the full Phoenix wording (session names, calendar ids) lives in the Why panel.
const plain = (v, res) => {
  const sym = res.card?.symbol ?? "this market";
  if (v.rule !== "marketClosed" || !v.utcNextTransition) return v.detail ?? v.rule;
  const until = `until ${when(v.utcNextTransition)}`;
  return v.session === "INTERNAL"
    ? `${/equit/i.test(res.card?.calendar?.calendarId ?? "") ? "The US stock market" : `${sym}'s home market`} is shut; Phoenix is pricing ${sym} internally ${until}. Your policy blocks trading it then.`
    : `Phoenix's calendar for ${sym} says ${v.value} ${until}. Your policy blocks trading outside the open session.`;
};
function render(res, o) {
  lastResult = res;
  $("ticket").dataset.mode = res.replay ? "replay" : res.verdict === "no_verdict" || res.refused_by === "reins-unavailable" ? "none" : "live";
  $("hero-hint").textContent = ""; // a caption belongs to the hero verdict only; hero() sets it after rendering
  unpend();
  const [text, cls] = stampHtml(res);
  showStamp(text, cls);
  const c = res.card;
  $("t-meta").textContent = "";
  let reason = "";
  if (res.verdict === "cleared") reason = `<p>Every rule passed on live Phoenix data. A plan id was issued (<span class="mono">${esc((res.plan_id ?? "").slice(0, 8))}…</span>, valid ${esc(res.ttlSec)} s); a real agent would now call <span class="mono">place_order</span>, which re-checks against fresh data first.</p>`;
  else if (res.verdict === "no_verdict") reason = `<p>${esc(res.note ?? "")}</p><p class="mono">${esc(res.detail ?? "")}</p>`;
  else reason = (res.violations ?? []).map((v) => `<p>${esc(plain(v, res))}</p>`).join("") + (res.violations?.[0]?.utcNextTransition ? `<p class="mono">next-market-calendar-transition.utcNextTransition = ${esc(res.violations[0].utcNextTransition)}</p>` : "");
  $("reason").innerHTML = reason;
  renderWhy(res);
  renderCounter(res);
  renderPolicy(res.policyApplied);
  if (c) {
    const l = c.liquidation;
    $("tierline").textContent = `Liquidation ${num(l.distancePct)} % from the fill: ${l.source}`;
    $("tierline").dataset.at = c.fetchedAt;
  } else { $("tierline").textContent = "No Phoenix data was read for this ticket, so no verdict was issued."; delete $("tierline").dataset.at; }
  tickAge();
  const unavailable = res.verdict === "no_verdict" || res.refused_by === "reins-unavailable";
  setBadge(unavailable ? "No Phoenix data · no verdict" : "Live Phoenix data · Solana mainnet · no wallet", unavailable);
  $("announce").textContent = `${stampHtml(res)[0]}.${res.fits?.sameBet ? ` Your bet: the same ticket after ${res.fits.sameBet.when === "calendar" ? when(res.fits.sameBet.after) : res.fits.sameBet.after}.` : ""}${res.fits?.options?.length ? ` ${res.fits.options[0].differentAsset ? "Different asset, your call" : "Fits"}: ${res.fits.options.map((o) => `${o.symbol}, ${o.notionalUsd} dollars at ${o.leverage}x`).join("; ")}.` : ""}`;
}

async function plan() {
  const mine = ++seq;
  const o = readOrder();
  renderMargin();
  if (!(o.notionalUsd > 0) || !(o.leverage > 0)) { clearVerdict(); setBadge("No verdict", true); $("announce").textContent = "Enter a size and a leverage."; showStamp("Enter a size and leverage", "none"); return; }
  markPending();
  showStamp("Checking Phoenix…", "skeleton");
  const r = await api("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...o, ...(Object.keys(override).length ? { policy: override } : {}) }) });
  if (mine !== seq) return; // a newer edit superseded this one
  if (r.status === 429) { clearVerdict(); setBadge("Rate limited · no verdict", true); $("announce").textContent = "Rate limited: no verdict."; showStamp("Slow down · rate limit", "none"); $("reason").innerHTML = `<p>${esc(r.body?.error ?? "rate limited")}. Try again in ${esc(r.body?.retryAfterSec ?? "a few")} s.</p>`; return; }
  if (!r.body || (!r.ok && !r.body.verdict)) { render({ verdict: "no_verdict", note: "The Reins function did not answer.", detail: `HTTP ${r.status}` }, o); return; }
  render(r.body, o);
  heroButton("Back to the live refusal");
}
const schedule = () => { markPending(); clearTimeout(timer); timer = setTimeout(plan, 300); };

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

// null hides the button (the live refusal is what the ticket shows); focus never falls to <body> when it hides
function heroButton(label) {
  const b = $("hero-btn");
  if (label == null) { if (document.activeElement === b) $("stamp").focus({ preventScroll: true }); b.hidden = true; return; }
  b.textContent = label; b.hidden = false;
}
async function hero() {
  if (busy) return;
  setBusy(true);
  clearVerdict();
  showStamp("Checking Phoenix…", "skeleton");
  let r;
  try { r = await api("/api/hero"); } finally { setBusy(false); }
  if (!r.body?.result) { render({ verdict: "no_verdict", note: "A live refusal needs live Phoenix data, and none could be read (Phoenix or the Reins function did not answer).", detail: r.body?.detail ?? `HTTP ${r.status}` }, order); heroButton("Try the live refusal again"); $("replay-btn").hidden = false; return; }
  const h = r.body;
  seq++;
  writeOrder(h.order);
  render({ ...h.result, policyApplied: h.policyApplied }, h.order);
  const unavail = h.result?.verdict === "no_verdict" || h.result?.refused_by === "reins-unavailable"; // Phoenix failed between the rung pick and the plan
  heroButton(unavail ? "Try the live refusal again" : null);
  const refused = h.result?.verdict === "refused" && !unavail;
  $("replay-btn").hidden = refused && h.rung === 1; // live market-closed refusal on screen → no need for the recording
  $("hero-hint").textContent = unavail
    ? `Phoenix did not answer in full just now, so there is no verdict.`
    : !refused
    ? `This ticket cleared on the data read just now; the refusal it was chosen for no longer holds.`
    : h.rung === 1
      ? `A real refusal, from Phoenix's own market calendar.`
      : `No Phoenix market was closed at the time of the read, so this is the next live refusal (${h.why}).${h.rung1Returns ? ` The market-closed case returns ${when(h.rung1Returns)}.` : ""}`;
}

// The Saturday capture, replayed through the same core (scripts/build-replay.mjs): shown only on request, always
// labelled with its capture time, never as live. Any edit after it is a live plan again.
async function replay() {
  if (busy) return;
  setBusy(true);
  clearVerdict();
  let r;
  try { r = await api("/replay/sat-internal-tsla-closed.json"); } finally { setBusy(false); }
  if (!r.body?.result) { render({ verdict: "no_verdict", note: "The recorded replay could not be loaded.", detail: `HTTP ${r.status}` }, order); return; }
  const h = r.body;
  seq++;
  writeOrder(h.order);
  render({ ...h.result, policyApplied: h.policyApplied, replay: true }, h.order);
  showStamp(`Replay · ${h.result.stamp}`, "replay");
  setBadge("Replay · recorded Phoenix data", true);
  $("t-meta").textContent = `Recorded Phoenix data · ${utc(h.recordedAt)}`;
  $("hero-hint").textContent = `Recorded ${utc(h.recordedAt)} from ${h.responses} captured Phoenix responses and run through the same rules. Not live: edit any field, or press "Show the live refusal", for a live verdict.`;
  $("replay-btn").hidden = false;
  heroButton("Show the live refusal");
  $("announce").textContent = `Replay, recorded ${utc(h.recordedAt)}: ${h.result.stamp}.`;
}

// "data read N s ago": the shared first-screen verdict is CDN-cached (30 s + up to 120 s stale-while-revalidate); a typed order is read fresh (≤ 10 s Phoenix cache). The age is always shown, in the badge and under the ticket.
function tickAge() {
  const el = $("age"), at = $("tierline").dataset.at;
  if (!at || lastResult?.replay) { el.textContent = ""; return; }
  const s = Math.max(0, Math.round((Date.now() - new Date(at)) / 1000));
  el.textContent = "";
  $("t-meta").textContent = `Phoenix data read ${s} s ago · ${utc(at)}${s > 90 ? " · edit any field to re-read" : ""}`;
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
$("replay-btn").addEventListener("click", replay); // aria-disabled (not disabled) while busy keeps keyboard focus on the button
$("counter").addEventListener("click", (e) => {
  const b = e.target.closest(".replan"); if (!b) return;
  writeOrder(JSON.parse(b.closest(".opt").dataset.o)); plan(); $("stamp").focus({ preventScroll: true });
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
  const [m] = await Promise.all([api("/api/markets"), location.hash === "#replay" ? replay() : hero()]);
  if (m.body?.markets) fillMarkets(m.body.markets);
  if (order.symbol) writeOrder(order);
  window.__reinsReady = true;
})();
