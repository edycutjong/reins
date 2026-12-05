// The one core flow: plan → refuse (with what fits) → re-plan → plan_id → place (live re-check) → journal.
// Deterministic: no model decides anything here. Invariants (architecture.md):
//   I1 nothing is placed without an unused plan_id younger than its TTL whose order hash matches
//   I2 every place re-evaluates the policy on facts fetched AFTER the plan (cache bypassed)
//   I3 the policy in force equals the hash pinned at start; a mismatch refuses everything until restart
//   I5 Tier B: Phoenix's liquidation estimate and the local margin engine disagreeing > tolerance refuses
//   I6 Tier B: when Phoenix's builder returns NO estimate (a new isolated subaccount), Phoenix's own liquidation price
//      for the filled position is read right after the fill (trader state + Hawkeye); under the user's floor, or
//      unreadable, Reins closes the position at once (reduce-only)
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { gatherFacts, assess, publicFacts, ReinsUnavailable, UnknownMarket } from "./phoenix/facts.mjs";
import { evaluate } from "./rules/phoenix.mjs";
import { findFits, rankCandidates } from "./fits.mjs";
import { budgetViolation, totalBudgetViolation } from "./tierb.mjs";
import { positionsFromState, restingFromState, distancePct } from "./phoenix/postfill.mjs";
import { hypotheticalLiquidation } from "./phoenix/margin.mjs";

// Phoenix's builder estimates liquidation at the order's WORST-CASE fill: the limit Reins sends (mark + maxSlippageBps
// for a buy), not the mark (measured 2026-12-05 on BTC and SOL at 0/5/30/100 bps: the estimate moves with
// maxPriceInTicks; the local engine at the same price lands within 8.5 bps: evidence/phoenix-probes/builder-liq-vs-fill.json). So the cross-check compares like with like.
export const worstFillUsd = (facts, order, policy) => (order.side === "long" ? facts.markPriceUsd * (1 + policy.maxSlippageBps / 1e4) : facts.markPriceUsd * (1 - policy.maxSlippageBps / 1e4));
// Tier B liquidation for the rules (plan, what fits, place re-check): the local engine at the worst-case fill, distance
// from the mark — the same number Phoenix's builder gives at place time. Without it a "what fits" cleared at the mark
// could be refused at place (measured: a real Claude Code session, SOL $24 @6x: 15.24 % at the mark, 14.95 % from the
// builder, floor 15 %). Tier A (no account) keeps the at-mark estimate.
export const TIER_B_LIQ_SOURCE = "Tier B: computed locally with Phoenix's Rise SDK margin calculator at the worst-case fill (mark + your max slippage), the price Phoenix's builder estimates at";
export const tierBLiquidation = (policy) => (facts, order, marginUsd) => {
  const fill = worstFillUsd(facts, order, policy);
  const at = (price) => hypotheticalLiquidation({ market: facts.restMarket, markPriceUsd: facts.markPriceUsd, side: order.side === "long" ? "bid" : "ask", notionalUsd: order.notionalUsd, collateralUsd: marginUsd, priceUsd: price }).liquidationPriceUsd;
  const liq = at(fill);
  const m = facts.markPriceUsd;
  const d = liq == null ? null : ((order.side === "long" ? m - liq : liq - m) / m) * 100;
  return { priceUsd: liq, distancePct: d, source: TIER_B_LIQ_SOURCE, hypothetical: true, worstFillUsd: fill, atMarkUsd: at(m) };
};
export const localLiqAtFill = (facts, order, marginUsd, fillUsd) => {
  try {
    return hypotheticalLiquidation({ market: facts.restMarket, markPriceUsd: facts.markPriceUsd, side: order.side === "long" ? "bid" : "ask", notionalUsd: order.notionalUsd, collateralUsd: marginUsd, priceUsd: fillUsd }).liquidationPriceUsd;
  } catch { return null; }
};

// A close (reduce-only market order) refuses to sell more than this far under the mark; it is never policy-blocked.
export const CLOSE_BOUND_BPS = 100;

export const OrderSchema = z
  .object({
    symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/, "a Phoenix symbol such as SOL or TSLA"),
    side: z.enum(["long", "short"]),
    notionalUsd: z.number().positive().max(10_000_000),
    leverage: z.number().positive().max(100),
  })
  .strict();

export const TIER_LABEL = Object.freeze({
  A: "Live Phoenix data · hypothetical account · local estimate",
  B: "Mainnet · signature ↗ Solscan",
  C: "Local simulation of the Phoenix program — not mainnet",
});

// A refusal never signs anything, so it never wears the "signature" label, even with a funded account.
export const TIER_LABEL_REFUSED_B = "Mainnet account · refused, nothing signed";

const sha = (x) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
export const orderHash = (o) => sha([o.symbol.toUpperCase(), o.side, o.notionalUsd, o.leverage]);
const r2 = (x) => (x == null ? x : Math.round(x * 100) / 100);

// What a cleared plan (or a refusal) shows: every number with its source.
export const planCard = (facts, order, a) => ({
  symbol: facts.symbol, kind: facts.kind, side: order.side, notionalUsd: order.notionalUsd, leverage: order.leverage,
  marginUsd: r2(a.marginUsd), sizeBaseLots: a.sizeBaseLots, sizeUnits: a.sizeUnits,
  markPriceUsd: facts.markPriceUsd, markSlot: facts.markSlot,
  liquidation: { priceUsd: r2(a.liq.priceUsd), distancePct: r2(a.liq.distancePct), source: a.liq.source, hypothetical: Boolean(a.liq.hypothetical) },
  phoenixTier: { index: a.tier.index, maxLeverage: a.tier.maxLeverage, maxSizeBaseLots: a.tier.maxSizeBaseLots },
  slippage: { bps: r2(a.slippage.slippageBps), avgFillUsd: a.slippage.avgPrice, filledByVisibleBook: a.slippage.filled },
  takerFeeUsd: r2(a.feeUsd),
  calendar: facts.calendar,
  funding: facts.funding && { ...facts.funding, annualisedPct: r2(facts.funding.annualisedPct) },
  earningsDates: facts.earningsDates,
  marginMode: facts.isolatedOnly ? "isolated-only market" : "cross-capable market (Reins trades it from an isolated subaccount)",
  fetchedAt: facts.fetchedAt,
  sources: facts.sources,
});

const slimV = ({ rule, field, source, value, limit }) => ({ rule, field, source, value, limit });

// deps: px (Phoenix REST), policyStore, journal, tierB() status, executor(status) -> executor (Tier B only), now(),
// existingPositionUsd(symbol, facts, tierBStatus) -> { longUsd, shortUsd } open exposure (Tier B reads the account;
// Tier A has no account -> zeros; a bare number is read as same-direction USD).
export const createReins = ({ px, policyStore, journal, tierB = () => ({ enabled: false, tier: "A", reason: "Tier A (keyless)" }), executor = null, now = () => new Date(), existingPositionUsd = async () => ({ longUsd: 0, shortUsd: 0 }), maxCandidates = 4, pinFor = () => null, tierBReads = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) => {
  const plans = new Map();
  const planTimes = [];
  const policyRef = () => { const p = policyStore.pinned?.(); return { source: policyStore.path, sha256: p?.hash ?? null }; };
  // Plans are kept until 10 min after expiry (so a late place still hears "planExpired"/"planUsed"), then dropped.
  const prune = () => { const cut = now().getTime() - 600_000; for (const [id, p] of plans) if (p.expiresAt.getTime() < cut) plans.delete(id); };
  // Shared "what fits" search (plan time and place-time re-check refusals).
  const withExposure = async (facts, tb) => ({ ...facts, exposure: await existingPositionUsd(facts.symbol, facts, tb) });
  const computeFits = (facts, order, violations, policy, ordersToday, tb) => findFits({
    facts, order, violations, evalOn: ctxFor(policy, ordersToday, tb), maxCandidates,
    factsFor: async (s) => withExposure(await gatherFacts(px, s, { now, withSession: false, lite: true }), tb),
    candidates: async ({ calendarRefusal }) => {
      const [m, s] = await Promise.all([px.markets(), px.statsLatest().catch(() => ({ body: null }))]);
      return rankCandidates({ markets: m.body, stats: s.body, policy, exclude: facts.symbol, calendarRefusal });
    },
  }).catch((e) => ({ kind: "none", reason: `could not compute what fits (${e.message})` }));
  // Tier B only: Reins has no execution price bound for sells (the order request documents only maxPriceInTicks).
  const tierBRules = (tb, policy, order, facts) => [budgetViolation(tb, policy), totalBudgetViolation(tb, facts.exposure, order), tb.enabled && order.side === "short" ? { rule: "tierBShortUnbounded", field: "maxPriceInTicks", source: "/v1/ix/place-isolated-market-order-enhanced", value: "short", limit: "long", fix: "none", detail: "Reins can bound a buy's fill price (maxPriceInTicks) but has no documented bound for a sell, so it does not send shorts on mainnet yet" } : null].filter(Boolean);

  // Exposure already open in the order's direction, per market. Each facts object carries its own market's
  // exposure (`exposure`), so a "what fits" candidate is judged on ITS position, never on the original market's.
  const sameSide = (e, side) => (typeof e === "number" ? e : side === "long" ? e?.longUsd ?? 0 : e?.shortUsd ?? 0);
  const ctxFor = (policy, ordersToday, tb = tierB()) => {
    const liquidation = tb.enabled ? tierBLiquidation(policy) : undefined;
    return (facts, order) => ctxEval(policy, ordersToday, liquidation)(facts, order);
  };
  const ctxEval = (policy, ordersToday, liquidation) => (facts, order) => {
    const a = assess(facts, order, { existingPositionUsd: sameSide(facts.exposure, order.side), ...(liquidation ? { liquidation } : {}) });
    return { violations: evaluate({ facts, order, a, policy, now: now(), ordersToday }), a };
  };

  const refusal = ({ client, order, violations, refused_by = "policy", fits = null, facts = null, a = null, plan_id = null, stage = "plan", policyHash = null, extra = {} }) => {
    const tier = tierB().tier;
    const row = journal.append({ kind: "refusal", stage, client, symbol: order?.symbol ?? null, side: order?.side ?? null, notionalUsd: order?.notionalUsd ?? null, leverage: order?.leverage ?? null, verdict: "refused", refused_by, violations: violations.map(slimV), fits, plan_id, tier, policyHash, sources: facts?.sources ?? null, ...extra });
    return { verdict: "refused", refused_by, stage, violations, fits, plan_id, tier, tierLabel: tier === "B" ? TIER_LABEL_REFUSED_B : TIER_LABEL[tier], card: facts && a ? planCard(facts, order, a) : null, policy: policyRef(), journalRow: row.n, ...extra };
  };

  const reinsRefusal = (args, rule, detail, fix = "none", more = {}) => refusal({ ...args, refused_by: "reins", violations: [{ rule, field: more.field ?? null, source: more.source ?? "reins", value: more.value ?? null, limit: more.limit ?? null, fix, detail }] });

  const unavailable = (args, e) => refusal({ ...args, refused_by: "reins-unavailable", violations: [{ rule: "phoenixUnavailable", field: null, source: e.endpoint, value: e.status, limit: "HTTP 200", fix: "wait", detail: e.message }], fits: { kind: "none", reason: "no verdict without live Phoenix data; try again shortly" } });

  const plan = async (input, { client = "unknown" } = {}) => {
    const parsed = OrderSchema.safeParse(input);
    if (!parsed.success) return reinsRefusal({ client, order: input }, "badInput", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const order = { ...parsed.data, symbol: parsed.data.symbol.toUpperCase() };
    const pol = policyStore.check();
    if (!pol.ok) return reinsRefusal({ client, order }, pol.rule, pol.detail, "none", { source: pol.path });
    const policy = pol.policy;

    // An agent looping on refusals is stopped too (counted per process, per minute).
    const t = now().getTime();
    while (planTimes.length && planTimes[0] <= t - 60_000) planTimes.shift();
    if (planTimes.length >= policy.maxPlansPerMinute) return reinsRefusal({ client, order, policyHash: pol.hash }, "planRate", `${planTimes.length} plans in the last minute; your policy allows ${policy.maxPlansPerMinute}`, "wait", { value: planTimes.length, limit: policy.maxPlansPerMinute, source: "policy" });
    planTimes.push(t);

    prune();
    const tb = tierB(); // read once per plan
    let facts;
    try {
      facts = await withExposure(await gatherFacts(px, order.symbol, { now }), tb); // Tier B: Phoenix trader state; failure refuses
    } catch (e) {
      if (e instanceof UnknownMarket) return reinsRefusal({ client, order, policyHash: pol.hash }, "unknownMarket", `${e.message}; the markets tool lists all of them`, "market", { value: order.symbol });
      if (e instanceof ReinsUnavailable) return unavailable({ client, order, policyHash: pol.hash }, e);
      throw e;
    }
    const ordersToday = journal.ordersToday(now());
    const { violations, a } = ctxFor(policy, ordersToday, tb)(facts, order);
    violations.push(...tierBRules(tb, policy, order, facts));

    if (violations.length) {
      const fits = await computeFits(facts, order, violations, policy, ordersToday, tb);
      return refusal({ client, order, violations, fits, facts, a, policyHash: pol.hash });
    }

    const plan_id = randomUUID();
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + policy.planTtlSec * 1000);
    const card = planCard(facts, order, a);
    plans.set(plan_id, { plan_id, order, orderHash: orderHash(order), policyHash: pol.hash, factsDigest: sha(publicFacts(facts)), createdAt, expiresAt, used: false, client, at: { currentState: facts.calendar.currentState, markPriceUsd: facts.markPriceUsd, liqDistancePct: r2(a.liq.distancePct), fundingAnnualisedPct: r2(facts.funding?.annualisedPct), slippageBps: r2(a.slippage.slippageBps) } });
    const row = journal.append({ kind: "plan", client, ...order, verdict: "cleared", violations: [], plan_id, expiresAt: expiresAt.toISOString(), tier: tb.tier, policyHash: pol.hash, liq: card.liquidation, sources: facts.sources });
    return { verdict: "cleared", plan_id, expiresAt: expiresAt.toISOString(), ttlSec: policy.planTtlSec, tier: tb.tier, tierLabel: TIER_LABEL[tb.tier], card, policy: policyRef(), journalRow: row.n, next: tb.enabled ? "place_order with this plan_id within the TTL" : "place_order re-checks it live; without the human's Tier B files it stops at would-place (no funded account)" };
  };

  // place() is serialized inside this process: two places racing could both pass the daily cap and the position
  // cap before either journals its send. (Across processes, the carried signer lock is the P5a item.)
  let lane = Promise.resolve();
  const place = (args, opts) => {
    const run = lane.then(() => placeOne(args, opts));
    lane = run.catch(() => {});
    return run;
  };
  const placeOne = async ({ plan_id } = {}, { client = "unknown" } = {}) => {
    const p = plans.get(plan_id);
    const args = { client, order: p?.order ?? null, plan_id: plan_id ?? null, stage: "place" };
    if (!p) return reinsRefusal(args, "planUnknown", `no plan ${plan_id} in this Reins process; plan_order first`);
    if (p.used) return reinsRefusal(args, "planUsed", `plan ${plan_id} was already used; a plan_id is single-use — plan again`);
    if (now() > p.expiresAt) {
      p.used = true;
      return reinsRefusal(args, "planExpired", `plan ${plan_id} expired at ${p.expiresAt.toISOString()} (TTL); plan again on fresh data`, "none", { value: now().toISOString(), limit: p.expiresAt.toISOString() });
    }
    const pol = policyStore.check();
    if (!pol.ok || pol.hash !== p.policyHash) {
      return reinsRefusal({ ...args, policyHash: p.policyHash }, "policyChanged", pol.ok ? "the policy changed since this plan was made; restart Reins" : pol.detail, "none", { source: pol.path });
    }
    p.used = true; // one-shot from here on, whatever happens next
    if (orderHash(p.order) !== p.orderHash) return reinsRefusal(args, "planTampered", "the stored order no longer matches its hash");

    const tb = tierB(); // read once per place: the exposure read and the send use the same tier
    let facts;
    try {
      facts = await withExposure(await gatherFacts(px, p.order.symbol, { now, fresh: true }), tb);
    } catch (e) {
      if (e instanceof ReinsUnavailable || e instanceof UnknownMarket) return unavailable({ ...args, policyHash: pol.hash }, e instanceof UnknownMarket ? new ReinsUnavailable(`/v1/view/exchange/market/${p.order.symbol}`, 404, e.message) : e);
      throw e;
    }
    const ordersToday = journal.ordersToday(now());
    const { violations, a } = ctxFor(pol.policy, ordersToday, tb)(facts, p.order);
    violations.push(...tierBRules(tb, pol.policy, p.order, facts));
    const nowAt = { currentState: facts.calendar.currentState, markPriceUsd: facts.markPriceUsd, liqDistancePct: r2(a.liq.distancePct), fundingAnnualisedPct: r2(facts.funding?.annualisedPct), slippageBps: r2(a.slippage.slippageBps) };
    const changed = Object.keys(nowAt).filter((k) => nowAt[k] !== p.at[k]).map((k) => ({ fact: k, atPlan: p.at[k], atPlace: nowAt[k] }));
    if (violations.length) {
      const fits = await computeFits(facts, p.order, violations, pol.policy, ordersToday, tb);
      return refusal({ ...args, violations, fits, facts, a, policyHash: pol.hash, extra: { recheck: "failed", changed } });
    }

    if (!tb.enabled) {
      const row = journal.append({ kind: "place", client, ...p.order, plan_id, verdict: "cleared", status: "would-place (no funded account)", sent: false, tier: "A", policyHash: pol.hash, changed, sources: facts.sources });
      return { verdict: "cleared", status: "would-place (no funded account)", plan_id, tier: "A", tierLabel: TIER_LABEL.A, reason: tb.reason, recheck: "passed", changed, card: planCard(facts, p.order, a), journalRow: row.n };
    }

    // Tier B: the owner's on-chain pin must name THIS policy file (src/pin.mjs), unless the owner opted out in TIER_B_OK.
    const pinCheck = pinFor(tb);
    if (pinCheck) {
      const pin = await pinCheck(pol.hash);
      if (pin.status !== "match") {
        return reinsRefusal({ ...args, policyHash: pol.hash }, "policyPinMismatch", `the owner's on-chain policy pin is "${pin.status}"${pin.pinnedSha256 ? ` (pinned sha256 ${pin.pinnedSha256.slice(0, 12)}…)` : ""} and the local policy is sha256 ${pol.hash.slice(0, 12)}…; Reins signs on mainnet only under the policy the owner pinned. Nothing was built or sent`, "none", { source: `${pin.network} memo from ${pin.owner}`, field: "reins-policy:v1 memo", value: pin.status, limit: "match" });
      }
    }
    // Tier B: Phoenix builds the unsigned order and its own liquidation estimate; cross-check, then sign + send.
    let ex, built;
    try {
      ex = await executor(tb);
    } catch (e) {
      return reinsRefusal({ ...args, policyHash: pol.hash }, "signerUnavailable", `the Tier B key could not be loaded (${e.message}); nothing was built or sent`, "none", { source: "reins (key file)" });
    }
    try {
      built = await ex.build({ facts, order: p.order, a, policy: pol.policy });
    } catch (e) {
      return refusal({ ...args, refused_by: "exchange", violations: [{ rule: "builderRefused", field: null, source: "/v1/ix/place-isolated-market-order-enhanced", value: e.status ?? null, limit: "HTTP 200", fix: "none", detail: e.message }], facts, a, policyHash: pol.hash });
    }
    const enh = built.estimatedLiquidationPriceUsd;
    // null/absent = Phoenix gave no estimate (new isolated subaccount): I6 post-fill check instead. Present but bad = refuse.
    const builderGaveNone = enh == null && tierBReads != null;
    const wrongSide = Number.isFinite(enh) && (p.order.side === "long" ? enh >= facts.markPriceUsd : enh <= facts.markPriceUsd);
    if ((!builderGaveNone && (!Number.isFinite(enh) || !(enh > 0) || wrongSide)) || a.liq.priceUsd == null) {
      return refusal({ ...args, violations: [{ rule: "liqSourcesUnavailable", field: "estimatedLiquidationPriceUsd", source: "/v1/ix/place-isolated-market-order-enhanced", value: enh, limit: "two liquidation estimates", fix: "none", detail: `a mainnet order needs Phoenix's own liquidation estimate AND the local margin engine's to agree; got builder=${enh ?? "none"}${wrongSide ? " (on the wrong side of the mark)" : ""}, local=${a.liq.priceUsd ?? "none"}` }], facts, a, policyHash: pol.hash });
    }
    const worstFill = worstFillUsd(facts, p.order, pol.policy);
    const localAtWorst = localLiqAtFill(facts, p.order, a.marginUsd, worstFill);
    if (!builderGaveNone) {
      if (!Number.isFinite(localAtWorst)) return refusal({ ...args, violations: [{ rule: "liqSourcesUnavailable", field: "estimatedLiquidationPriceUsd", source: "local margin engine at the worst-case fill", value: null, limit: "two liquidation estimates", fix: "none", detail: `the local margin engine gave no liquidation price at the worst-case fill $${r2(worstFill)}` }], facts, a, policyHash: pol.hash });
      const diffBps = (Math.abs(enh - localAtWorst) / localAtWorst) * 1e4;
      const enhDist = (Math.abs(facts.markPriceUsd - enh) / facts.markPriceUsd) * 100;
      const v = [];
      if (diffBps > pol.policy.liqSourceToleranceBps) v.push({ rule: "liqSourcesDisagree", field: "estimatedLiquidationPriceUsd", source: "/v1/ix/place-isolated-market-order-enhanced vs local margin engine", value: r2(diffBps), limit: pol.policy.liqSourceToleranceBps, fix: "none", detail: `Phoenix's builder estimates liquidation at $${r2(enh)}, the local margin engine at $${r2(localAtWorst)}, both at the worst-case fill $${r2(worstFill)} (${r2(diffBps)} bps apart, tolerance ${pol.policy.liqSourceToleranceBps})` });
      if (enhDist < pol.policy.minLiqDistancePct) v.push({ rule: "minLiqDistancePct", field: "estimatedLiquidationPriceUsd", source: "/v1/ix/place-isolated-market-order-enhanced", value: r2(enhDist), limit: pol.policy.minLiqDistancePct, fix: "size", detail: `Phoenix's builder puts liquidation ${r2(enhDist)} % away, under your ${pol.policy.minLiqDistancePct} % floor` });
      if (v.length) return refusal({ ...args, violations: v, fits: v.every((x) => x.fix === "size") ? await computeFits(facts, p.order, v, pol.policy, ordersToday, tb) : null, facts, a, policyHash: pol.hash });
    }
    const intent = journal.append({ kind: "place", client, ...p.order, plan_id, verdict: "cleared", sent: "unknown", tier: "B", policyHash: pol.hash, builderLiqUsd: enh ?? null, localLiqAtWorstFillUsd: r2(localAtWorst), worstFillUsd: r2(worstFill), liqCheck: builderGaveNone ? "post-fill (builder gave no estimate)" : "pre-trade (builder vs local)", request: { ...built.request, authority: undefined, positionAuthority: undefined } });
    let r;
    try {
      r = await ex.send(built.instructions);
    } catch (e) {
      // If the tx was already submitted, keep its signature: it may have landed (verify-receipts / Solscan will tell).
      try { journal.append({ kind: "exchange_error", client, ...p.order, plan_id, placeRow: intent.n, stage: e.submitted ? "confirm" : "send", signature: e.signature ?? null, error: e.message, tier: "B" }); } catch { /* the result below still carries the signature */ }
      return { verdict: "send_failed", refused_by: "exchange", plan_id, signature: e.signature ?? null, submitted: Boolean(e.submitted), detail: e.message, next: e.submitted ? "the tx was submitted but not confirmed; check the signature before planning again" : "the plan is consumed (no blind retry); plan again", tier: "B" };
    }
    // The tx is out: whatever happens to the journal now, the caller gets the signature.
    // I6: Phoenix's own liquidation for the filled position (always read when Tier B reads are wired; decisive when the
    // builder gave no estimate). Under the floor, or unreadable after a no-estimate fill → close now.
    let postFill = null, autoClose = null;
    if (r.txStatus === "confirmed" && tierBReads) {
      postFill = await readPostFill(ex, facts, p.order, pol.policy, a);
      if (builderGaveNone && (postFill.breach || postFill.status !== "verified")) {
        autoClose = await closeOne({ symbol: p.order.symbol }, { client: "reins (auto-close)", reason: postFill.breach ? "postFillBelowFloor" : "postFillUnverified" }).catch((e) => ({ verdict: "close_failed", detail: e.message }));
      }
    }
    let row = null;
    try { row = journal.append({ kind: "receipt", client, ...p.order, plan_id, placeRow: intent.n, signature: r.signature, slot: r.slot, txStatus: r.txStatus, err: r.err, programs: built.programs ?? null, tier: "B", liqCheck: builderGaveNone ? "post-fill" : "pre-trade", builderLiqUsd: enh ?? null, localLiqUsd: r2(a.liq.atMarkUsd ?? a.liq.priceUsd), localLiqAtWorstFillUsd: r2(localAtWorst), ...(postFill ? { postFill } : {}), ...(autoClose ? { autoClose: { verdict: autoClose.verdict, signature: autoClose.signature ?? null } } : {}) }); } catch { /* journal unwritable */ }
    return { verdict: r.txStatus === "confirmed" ? "placed" : "sent", signature: r.signature, slot: r.slot, txStatus: r.txStatus, err: r.err, solscan: `https://solscan.io/tx/${r.signature}`, plan_id, tier: "B", tierLabel: TIER_LABEL.B, liquidationCheck: { builderEstimateUsd: enh ?? null, localEstimateUsd: r2(a.liq.atMarkUsd ?? a.liq.priceUsd), worstFillUsd: r2(worstFill), localAtWorstFillUsd: r2(localAtWorst), postFill, ...(autoClose ? { autoClose } : {}) }, card: planCard(facts, p.order, a), journalRow: row?.n ?? null, ...(row ? {} : { journal: "the receipt row could not be written; keep this signature" }) };
  };

  // Phoenix's numbers for the position that now exists (retries: the trader state lags the fill by a slot or two).
  const readPostFill = async (ex, facts, order, policy, a) => {
    let pos = null, err = null;
    for (let i = 0; i < 6 && !pos; i++) {
      if (i) await sleep(1500);
      try {
        pos = positionsFromState(await tierBReads.state(ex.authority)).find((x) => x.symbol === facts.symbol && (order.side === "long" ? x.basePositionLots > 0 : x.basePositionLots < 0) && Number.isFinite(x.liquidationPriceUsd)) ?? null;
      } catch (e) { err = e.message; }
    }
    if (!pos) return { status: "unverified", detail: err ?? `no ${facts.symbol} position with a Phoenix liquidation price in the trader state after the fill`, floorPct: policy.minLiqDistancePct, breach: false };
    const hawk = await tierBReads.hawkeye({ authority: ex.authority, pdaIndex: ex.pdaIndex, subaccountIndex: pos.subaccountIndex, symbol: facts.symbol, market: { tickSize: facts.restMarket.tickSize, baseLotsDecimals: facts.baseLotsDecimals } });
    const mark = hawk.ok && Number.isFinite(hawk.markPriceUsd) ? hawk.markPriceUsd : facts.markPriceUsd;
    // Side-aware: a long's liquidation must sit BELOW the mark (a short's above); the wrong side reads negative = breach.
    const signed = (liq) => { const d = distancePct(mark, liq); return d == null ? null : (order.side === "long" ? liq < mark : liq > mark) ? d : -d; };
    const dState = signed(pos.liquidationPriceUsd);
    const dHawk = hawk.ok ? signed(hawk.liquidationPriceUsd) : null;
    const worst = Math.min(...[dState, dHawk].filter(Number.isFinite));
    return {
      status: "verified", subaccountIndex: pos.subaccountIndex, basePositionLots: pos.basePositionLots, entryPriceUsd: pos.entryPriceUsd, markPriceUsd: r2(mark),
      phoenixStateLiqUsd: r2(pos.liquidationPriceUsd), phoenixStateDistancePct: r2(dState), hawkeye: { ...hawk, liquidationPriceUsd: r2(hawk.liquidationPriceUsd), markPriceUsd: r2(hawk.markPriceUsd) }, hawkeyeDistancePct: r2(dHawk),
      localLiqUsd: r2(a.liq.atMarkUsd ?? a.liq.priceUsd), localVsPhoenixBps: r2((Math.abs((a.liq.atMarkUsd ?? a.liq.priceUsd) - pos.liquidationPriceUsd) / pos.liquidationPriceUsd) * 1e4),
      floorPct: policy.minLiqDistancePct, breach: worst < policy.minLiqDistancePct,
      sources: ["/v1/trader/state snapshot.subaccounts[].margin.positions[symbol].liquidationPrice", "hawkeye viewLiquidationPrice"],
    };
  };

  // close_position: reduce-only market close of the account's position in one market. Never blocked by the policy
  // (it only reduces risk); Tier B only. One isolated subaccount per call; `remaining` says if another holds the symbol.
  const closeOne = async ({ symbol } = {}, { client = "unknown", reason = "requested" } = {}) => {
    const SYM = String(symbol ?? "").toUpperCase();
    const args = { client, order: null, plan_id: null, stage: "close" };
    const tb = tierB();
    if (!tb.enabled) return reinsRefusal(args, "tierBNotEnabled", `close_position acts on a funded Phoenix account; ${tb.reason}`);
    if (!tierBReads) return reinsRefusal(args, "tierBNotEnabled", "close_position needs the Tier B account reads, which this Reins build does not have");
    let ex;
    try { ex = await executor(tb); } catch (e) { return reinsRefusal(args, "signerUnavailable", `the Tier B key could not be loaded (${e.message}); nothing was built or sent`, "none", { source: "reins (key file)" }); }
    let held;
    try { held = positionsFromState(await tierBReads.state(ex.authority)).filter((x) => x.symbol === SYM); }
    catch (e) { return reinsRefusal(args, "reinsUnavailable", `could not read the account's positions (${e.message}); nothing was sent`, "none", { source: "/v1/trader/state" }); }
    if (!held.length) {
      journal.append({ kind: "close", client, symbol: SYM, reason, verdict: "nothing-to-close", sent: false, tier: "B" });
      return { verdict: "nothing-to-close", symbol: SYM, detail: `the account holds no ${SYM} position (Phoenix trader state)`, tier: "B" };
    }
    const pos = held[0];
    let facts, built;
    try {
      facts = await gatherFacts(px, SYM, { now, fresh: true, withSession: false });
      built = await ex.buildClose({ facts, lots: pos.basePositionLots, boundBps: CLOSE_BOUND_BPS });
    } catch (e) {
      return reinsRefusal({ ...args, refused_by: "exchange" }, "builderRefused", `Phoenix did not build the close (${e.message}); nothing was sent`, "none", { source: "/v1/ix/place-isolated-market-order-enhanced" });
    }
    const intent = journal.append({ kind: "close", client, symbol: SYM, reason, sent: "unknown", tier: "B", subaccountIndex: pos.subaccountIndex, basePositionLots: pos.basePositionLots, markPriceUsd: facts.markPriceUsd, boundBps: CLOSE_BOUND_BPS, request: { ...built.request, authority: undefined, positionAuthority: undefined } });
    let r;
    try { r = await ex.send(built.instructions); }
    catch (e) {
      try { journal.append({ kind: "exchange_error", client, symbol: SYM, action: "close", closeRow: intent.n, stage: e.submitted ? "confirm" : "send", signature: e.signature ?? null, error: e.message, tier: "B" }); } catch { /* still return */ }
      return { verdict: "send_failed", refused_by: "exchange", action: "close", symbol: SYM, signature: e.signature ?? null, submitted: Boolean(e.submitted), detail: e.message, tier: "B" };
    }
    let after = null;
    for (let i = 0; i < 4; i++) {
      if (i) await sleep(1500);
      try { after = positionsFromState(await tierBReads.state(ex.authority)).filter((x) => x.symbol === SYM); } catch { after = null; }
      if (after && !after.some((x) => x.subaccountIndex === pos.subaccountIndex)) break;
    }
    const remaining = after ? after.reduce((t, x) => t + Math.abs(x.basePositionLots), 0) : null;
    let row = null;
    try { row = journal.append({ kind: "receipt", action: "close", client, symbol: SYM, reason, closeRow: intent.n, signature: r.signature, slot: r.slot, txStatus: r.txStatus, err: r.err, programs: built.programs ?? null, closedLots: pos.basePositionLots, remainingLots: remaining, tier: "B" }); } catch { /* journal unwritable */ }
    return { verdict: r.txStatus === "confirmed" ? "closed" : "sent", action: "close", symbol: SYM, reason, signature: r.signature, slot: r.slot, txStatus: r.txStatus, err: r.err, solscan: `https://solscan.io/tx/${r.signature}`, closedLots: pos.basePositionLots, remainingLots: remaining, tier: "B", tierLabel: TIER_LABEL.B, journalRow: row?.n ?? null };
  };
  const close = (args, opts) => {
    const run = lane.then(() => closeOne(args, opts));
    lane = run.catch(() => {});
    return run;
  };

  // cancel_all: Reins' own orders are market orders and never rest. It reads the account and reports what rests;
  // anything resting was placed outside Reins and is left to the user (no cancel is sent).
  const cancelAll = async ({ client = "unknown" } = {}) => {
    const tb = tierB();
    const args = { client, order: null, plan_id: null, stage: "cancel_all" };
    if (!tb.enabled || !tierBReads) return reinsRefusal(args, "tierBNotEnabled", `cancel_all acts on a funded Phoenix account; ${tb.reason ?? "no Tier B reads"}`);
    const authority = tb.owner ?? (await executor(tb)).authority;
    let resting;
    try { resting = restingFromState(await tierBReads.state(authority)); }
    catch (e) { return reinsRefusal(args, "reinsUnavailable", `could not read the account (${e.message})`, "none", { source: "/v1/trader/state" }); }
    if (resting.orders === 0 && resting.triggers === 0) return { verdict: "nothing-to-cancel", ...resting, detail: "no resting orders or triggers on the account (Phoenix trader state); Reins' own orders are market orders and never rest", tier: "B" };
    return reinsRefusal(args, "restingOutsideReins", `${resting.orders} resting order(s) and ${resting.triggers} trigger(s) on the account were not placed by Reins (its orders never rest); cancel them on phoenix.trade`, "none", { source: "/v1/trader/state", value: resting.orders + resting.triggers, limit: 0 });
  };

  // Every plan carries the owner's pin status when a pin is configured (a refusal or a clearance alike).
  const planWithPin = async (...args) => {
    const r = await plan(...args);
    const check = pinFor(tierB());
    if (check && r?.policy?.sha256) r.pin = await check(r.policy.sha256);
    return r;
  };
  return { plan: planWithPin, place, close, cancelAll, plans, policyStore, journal, tierB };
};
