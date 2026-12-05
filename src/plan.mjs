// The one core flow: plan → refuse (with what fits) → re-plan → plan_id → place (live re-check) → journal.
// Deterministic: no model decides anything here. Invariants (architecture.md):
//   I1 nothing is placed without an unused plan_id younger than its TTL whose order hash matches
//   I2 every place re-evaluates the policy on facts fetched AFTER the plan (cache bypassed)
//   I3 the policy in force equals the hash pinned at start; a mismatch refuses everything until restart
//   I5 Tier B: Phoenix's liquidation estimate and the local margin engine disagreeing > tolerance refuses
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { gatherFacts, assess, publicFacts, ReinsUnavailable, UnknownMarket } from "./phoenix/facts.mjs";
import { evaluate } from "./rules/phoenix.mjs";
import { findFits, rankCandidates } from "./fits.mjs";
import { budgetViolation, totalBudgetViolation } from "./tierb.mjs";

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
export const createReins = ({ px, policyStore, journal, tierB = () => ({ enabled: false, tier: "A", reason: "Tier A (keyless)" }), executor = null, now = () => new Date(), existingPositionUsd = async () => ({ longUsd: 0, shortUsd: 0 }), maxCandidates = 4, pinFor = () => null }) => {
  const plans = new Map();
  const planTimes = [];
  const policyRef = () => { const p = policyStore.pinned?.(); return { source: policyStore.path, sha256: p?.hash ?? null }; };
  // Plans are kept until 10 min after expiry (so a late place still hears "planExpired"/"planUsed"), then dropped.
  const prune = () => { const cut = now().getTime() - 600_000; for (const [id, p] of plans) if (p.expiresAt.getTime() < cut) plans.delete(id); };
  // Shared "what fits" search (plan time and place-time re-check refusals).
  const withExposure = async (facts, tb) => ({ ...facts, exposure: await existingPositionUsd(facts.symbol, facts, tb) });
  const computeFits = (facts, order, violations, policy, ordersToday, tb) => findFits({
    facts, order, violations, evalOn: ctxFor(policy, ordersToday), maxCandidates,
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
  const ctxFor = (policy, ordersToday) => (facts, order) => {
    const a = assess(facts, order, { existingPositionUsd: sameSide(facts.exposure, order.side) });
    return { violations: evaluate({ facts, order, a, policy, now: now(), ordersToday }), a };
  };

  const refusal = ({ client, order, violations, refused_by = "policy", fits = null, facts = null, a = null, plan_id = null, stage = "plan", policyHash = null, extra = {} }) => {
    const tier = tierB().tier;
    const row = journal.append({ kind: "refusal", stage, client, symbol: order?.symbol ?? null, side: order?.side ?? null, notionalUsd: order?.notionalUsd ?? null, leverage: order?.leverage ?? null, verdict: "refused", refused_by, violations: violations.map(slimV), fits, plan_id, tier, policyHash, sources: facts?.sources ?? null, ...extra });
    return { verdict: "refused", refused_by, stage, violations, fits, plan_id, tier, tierLabel: TIER_LABEL[tier], card: facts && a ? planCard(facts, order, a) : null, policy: policyRef(), journalRow: row.n, ...extra };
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
    const { violations, a } = ctxFor(policy, ordersToday)(facts, order);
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
    const { violations, a } = ctxFor(pol.policy, ordersToday)(facts, p.order);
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
    const wrongSide = Number.isFinite(enh) && (p.order.side === "long" ? enh >= facts.markPriceUsd : enh <= facts.markPriceUsd);
    if (!Number.isFinite(enh) || !(enh > 0) || wrongSide || a.liq.priceUsd == null) {
      return refusal({ ...args, violations: [{ rule: "liqSourcesUnavailable", field: "estimatedLiquidationPriceUsd", source: "/v1/ix/place-isolated-market-order-enhanced", value: enh, limit: "two liquidation estimates", fix: "none", detail: `a mainnet order needs Phoenix's own liquidation estimate AND the local margin engine's to agree; got builder=${enh ?? "none"}${wrongSide ? " (on the wrong side of the mark)" : ""}, local=${a.liq.priceUsd ?? "none"}` }], facts, a, policyHash: pol.hash });
    }
    {
      const diffBps = (Math.abs(enh - a.liq.priceUsd) / a.liq.priceUsd) * 1e4;
      const enhDist = (Math.abs(facts.markPriceUsd - enh) / facts.markPriceUsd) * 100;
      const v = [];
      if (diffBps > pol.policy.liqSourceToleranceBps) v.push({ rule: "liqSourcesDisagree", field: "estimatedLiquidationPriceUsd", source: "/v1/ix/place-isolated-market-order-enhanced vs local margin engine", value: r2(diffBps), limit: pol.policy.liqSourceToleranceBps, fix: "none", detail: `Phoenix's builder estimates liquidation at $${r2(enh)}, the local margin engine at $${r2(a.liq.priceUsd)} (${r2(diffBps)} bps apart, tolerance ${pol.policy.liqSourceToleranceBps})` });
      if (enhDist < pol.policy.minLiqDistancePct) v.push({ rule: "minLiqDistancePct", field: "estimatedLiquidationPriceUsd", source: "/v1/ix/place-isolated-market-order-enhanced", value: r2(enhDist), limit: pol.policy.minLiqDistancePct, fix: "size", detail: `Phoenix's builder puts liquidation ${r2(enhDist)} % away, under your ${pol.policy.minLiqDistancePct} % floor` });
      if (v.length) return refusal({ ...args, violations: v, facts, a, policyHash: pol.hash });
    }
    const intent = journal.append({ kind: "place", client, ...p.order, plan_id, verdict: "cleared", sent: "unknown", tier: "B", policyHash: pol.hash, builderLiqUsd: enh, request: { ...built.request, authority: undefined, positionAuthority: undefined } });
    let r;
    try {
      r = await ex.send(built.instructions);
    } catch (e) {
      // If the tx was already submitted, keep its signature: it may have landed (verify-receipts / Solscan will tell).
      try { journal.append({ kind: "exchange_error", client, ...p.order, plan_id, placeRow: intent.n, stage: e.submitted ? "confirm" : "send", signature: e.signature ?? null, error: e.message, tier: "B" }); } catch { /* the result below still carries the signature */ }
      return { verdict: "send_failed", refused_by: "exchange", plan_id, signature: e.signature ?? null, submitted: Boolean(e.submitted), detail: e.message, next: e.submitted ? "the tx was submitted but not confirmed; check the signature before planning again" : "the plan is consumed (no blind retry); plan again", tier: "B" };
    }
    // The tx is out: whatever happens to the journal now, the caller gets the signature.
    let row = null;
    try { row = journal.append({ kind: "receipt", client, ...p.order, plan_id, placeRow: intent.n, signature: r.signature, slot: r.slot, txStatus: r.txStatus, err: r.err, programs: built.programs ?? null, tier: "B" }); } catch { /* journal unwritable */ }
    return { verdict: r.txStatus === "confirmed" ? "placed" : "sent", signature: r.signature, slot: r.slot, txStatus: r.txStatus, err: r.err, solscan: `https://solscan.io/tx/${r.signature}`, plan_id, tier: "B", tierLabel: TIER_LABEL.B, card: planCard(facts, p.order, a), journalRow: row?.n ?? null, ...(row ? {} : { journal: "the receipt row could not be written; keep this signature" }) };
  };

  // Every plan carries the owner's pin status when a pin is configured (a refusal or a clearance alike).
  const planWithPin = async (...args) => {
    const r = await plan(...args);
    const check = pinFor(tierB());
    if (check && r?.policy?.sha256) r.pin = await check(r.policy.sha256);
    return r;
  };
  return { plan: planWithPin, place, plans, policyStore, journal, tierB };
};
