// Phoenix public REST (https://perp-api.phoenix.trade). Reads need no key and no wallet; the ix builders
// return UNSIGNED transactions. Every call keeps what an evidence file needs: url, status, fetchedAt, raw body.
export const PHOENIX_API = process.env.PHOENIX_API ?? "https://perp-api.phoenix.trade";

export class PhoenixHttpError extends Error {
  constructor(method, path, status, body) {
    super(`Phoenix ${method} ${path} -> HTTP ${status}: ${typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`);
    Object.assign(this, { name: "PhoenixHttpError", method, path, status, body });
  }
}

// One retry on network errors and 429/5xx (with a short backoff); a 4xx is Phoenix's answer and is returned as an error.
export const createPhoenixRest = ({ base = PHOENIX_API, fetchImpl = globalThis.fetch, timeoutMs = 8000, retries = 1, now = () => new Date() } = {}) => {
  const call = async (method, path, body) => {
    const url = base + path;
    let last;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const started = Date.now();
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
        const meta = { method, url, status: res.status, fetchedAt: now().toISOString(), ms: Date.now() - started };
        if (res.ok) return { ...meta, body: parsed };
        last = new PhoenixHttpError(method, path, res.status, parsed);
        last.meta = meta;
        if (res.status !== 429 && res.status < 500) throw last;
      } catch (e) {
        if (e instanceof PhoenixHttpError && e.status !== 429 && e.status < 500) throw e;
        last = e;
      }
      if (attempt < retries) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    throw last;
  };
  const enc = encodeURIComponent;
  return {
    base,
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
    // Reads used by the guard (all keyless).
    exchangeStatus: () => call("GET", "/v1/view/exchange/status"),
    markets: () => call("GET", "/v1/view/exchange/markets"),
    market: (symbol) => call("GET", `/v1/view/exchange/market/${enc(symbol)}`),
    marketCalendar: (symbol) => call("GET", `/v1/market/${enc(symbol)}/market-calendar`),
    nextCalendarTransition: (symbol) => call("GET", `/v1/market/${enc(symbol)}/next-market-calendar-transition`),
    fundingRates: (symbol) => call("GET", `/v1/funding/${enc(symbol)}/rates`),
    fundingOverview: (symbol) => call("GET", symbol ? `/v1/funding/overview/${enc(symbol)}` : "/v1/funding/overview"),
    orderbook: (symbol) => call("GET", `/v1/view/orderbook/${enc(symbol)}`),
    statsLatest: () => call("GET", "/v1/markets/stats/latest"),
    markPrice: (symbol) => call("GET", `/v1/market/${enc(symbol)}/mark-price`),
    traderCapabilities: () => call("GET", "/v1/view/trader-capabilities"),
    traderState: (authority) => call("GET", `/v1/trader/state/${enc(authority)}`),
    inviteCheck: (wallet) => call("GET", `/v1/invite/check/${enc(wallet)}`),
    // Unsigned builders (POST). Reins never signs these for anyone but the human's own position authority.
    buildRegisterIxs: (body) => call("POST", "/v1/exchange/build-register-ixs", body),
    buildIsolatedMarketOrderEnhanced: (body) => call("POST", "/v1/ix/place-isolated-market-order-enhanced", body),
    buildPositionConditionalOrder: (body) => call("POST", "/v1/ix/place-position-conditional-order", body),
  };
};
