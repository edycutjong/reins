// Phoenix public REST (https://perp-api.phoenix.trade). Reads need no key and no wallet; the ix builders
// return UNSIGNED transactions. Every call keeps what an evidence file needs: url, status, fetchedAt, raw body.
//
// Rate limit (measured 2026-12-05, evidence/phoenix-rate-limit.json): ~19 back-to-back requests pass, then HTTP 429
// with `retry-after: 2`, recovering at about one request per second. So every client spends from a token bucket
// sized under that (burst 15, refill 1/s), honours Retry-After on a 429, and can cache GETs for a few seconds
// (cacheMs) so one plan and its "what fits" search never ask Phoenix the same question twice.
export const PHOENIX_API = process.env.PHOENIX_API ?? "https://perp-api.phoenix.trade";

export class PhoenixHttpError extends Error {
  constructor(method, path, status, body) {
    super(`Phoenix ${method} ${path} -> HTTP ${status}: ${typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`);
    Object.assign(this, { name: "PhoenixHttpError", method, path, status, body });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One retry on network errors and 5xx (short backoff); up to `retries429` waits on a 429, each as long as
// Phoenix's Retry-After says (capped at 3 s). Any other 4xx is Phoenix's answer and is thrown as-is.
export const createPhoenixRest = ({
  base = PHOENIX_API, fetchImpl = globalThis.fetch, timeoutMs = 8000, retries = 1, retries429 = 2,
  limit = { burst: 15, perSec: 1 }, maxWaitMs = Infinity, cacheMs = 0, now = () => new Date(), wait = sleep,
} = {}) => {
  // Token bucket (limit: null disables it — tests on captured fixtures). Reservations are taken synchronously,
  // so concurrent callers queue in order instead of all waking at once.
  let tokens = limit?.burst ?? 0;
  let last = Date.now();
  const pace = async () => {
    if (!limit) return;
    const t = Date.now();
    tokens = Math.min(limit.burst, tokens + ((t - last) / 1000) * limit.perSec);
    last = t;
    // A shared server (the live page) must not queue a visitor for half a minute behind Phoenix's public limit:
    // past maxWaitMs it says so, and Reins answers "no verdict" instead of making the visitor wait.
    if ((-(tokens - 1) / limit.perSec) * 1000 > maxWaitMs) throw new PhoenixHttpError("GET", "(rate-limit queue)", 429, `Phoenix's public rate limit (~1 request/s) is saturated; retry in ${Math.ceil(-(tokens - 1) / limit.perSec)} s`);
    tokens -= 1;
    if (tokens < 0) await wait((-tokens / limit.perSec) * 1000);
  };
  const cache = new Map(); // path -> { until, promise }
  const call = async (method, path, body) => {
    const url = base + path;
    let last;
    let tries = 0;
    let waits429 = 0;
    for (;;) {
      await pace();
      const started = Date.now();
      let retryAfterMs = 400 * (tries + 1);
      try {
        const res = await fetchImpl(url, {
          method,
          headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        let parsed;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
        const meta = { method, url, path, status: res.status, fetchedAt: now().toISOString(), ms: Date.now() - started };
        if (res.ok) return { ...meta, body: parsed };
        last = new PhoenixHttpError(method, path, res.status, parsed);
        last.meta = meta;
        if (res.status === 429) {
          const ra = Number(res.headers?.get?.("retry-after"));
          retryAfterMs = Math.min(3000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000);
          if (waits429++ < retries429) { await wait(retryAfterMs); continue; }
          throw last;
        }
        if (res.status < 500) throw last;
      } catch (e) {
        if (e instanceof PhoenixHttpError && (e.status === 429 || e.status < 500)) throw e;
        last = e;
      }
      if (tries++ >= retries) throw last;
      await wait(retryAfterMs);
    }
  };
  const get = (path, { fresh = false } = {}) => {
    if (!cacheMs || fresh) return call("GET", path);
    const hit = cache.get(path);
    const t = Date.now();
    if (hit && hit.until > t) return hit.promise;
    const promise = call("GET", path);
    cache.set(path, { until: t + cacheMs, promise });
    promise.catch(() => cache.delete(path)); // never cache a failure
    return promise;
  };
  const enc = encodeURIComponent;
  return {
    base,
    get,
    post: (path, body) => call("POST", path, body),
    clearCache: () => cache.clear(),
    // Reads used by the guard (all keyless). `o.fresh` bypasses the cache (place-time re-checks use it).
    exchangeStatus: (o) => get("/v1/view/exchange/status", o),
    markets: (o) => get("/v1/view/exchange/markets", o),
    market: (symbol, o) => get(`/v1/view/exchange/market/${enc(symbol)}`, o),
    marketCalendar: (symbol, o) => get(`/v1/market/${enc(symbol)}/market-calendar`, o),
    nextCalendarTransition: (symbol, o) => get(`/v1/market/${enc(symbol)}/next-market-calendar-transition`, o),
    fundingRates: (symbol, o) => get(`/v1/funding/${enc(symbol)}/rates`, o),
    fundingOverview: (symbol, o) => get(symbol ? `/v1/funding/overview/${enc(symbol)}` : "/v1/funding/overview", o),
    orderbook: (symbol, o) => get(`/v1/view/orderbook/${enc(symbol)}`, o),
    statsLatest: (o) => get("/v1/markets/stats/latest", o),
    markPrice: (symbol, o) => get(`/v1/market/${enc(symbol)}/mark-price`, o),
    traderCapabilities: (o) => get("/v1/view/trader-capabilities", o),
    traderState: (authority, o) => get(`/v1/trader/state/${enc(authority)}`, o),
    inviteCheck: (wallet, o) => get(`/v1/invite/check/${enc(wallet)}`, o),
    // Unsigned builders (POST). Reins never signs these for anyone but the human's own position authority.
    buildRegisterIxs: (body) => call("POST", "/v1/exchange/build-register-ixs", body),
    buildIsolatedMarketOrderEnhanced: (body) => call("POST", "/v1/ix/place-isolated-market-order-enhanced", body),
    buildPositionConditionalOrder: (body) => call("POST", "/v1/ix/place-position-conditional-order", body),
  };
};
