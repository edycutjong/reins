// Phoenix public REST (https://perp-api.phoenix.trade). Reads need no key and no wallet; the ix builders
// return UNSIGNED transactions. Every call keeps what an evidence file needs: url, status, fetchedAt, raw body.
//
// Rate limit (measured 2026-12-05, see docs/PHOENIX_FEEDBACK.md): a burst of ~7 requests, then HTTP 429
// with `retry-after: 2`; ~3 requests/s sustained pass. So every client paces its requests (minIntervalMs),
// honours Retry-After on a 429, and can cache GETs for a few seconds (cacheMs) so one plan and its
// "what fits" search never ask Phoenix the same question twice.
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
  minIntervalMs = 340, cacheMs = 0, now = () => new Date(), wait = sleep,
} = {}) => {
  let nextSlot = 0; // pacing: the earliest time the next request may start
  const pace = async () => {
    const t = Date.now();
    const at = Math.max(t, nextSlot);
    nextSlot = at + minIntervalMs;
    if (at > t) await wait(at - t);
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
