// Minimal HTTP helpers: every request carries a User-Agent (the public REST
// endpoints answer 403 without one) and a timeout.
export const USER_AGENT = "qore-sim/0.1 (+https://qorechain.io)";

// Public endpoints sit behind a rate limiter (HTTP 429, "error code: 1015").
// Every request goes through politeFetch: a User-Agent, at most MAX_INFLIGHT
// concurrent requests per host, and backoff on 429 / 503.
const MAX_INFLIGHT = 3;
const inflight = new Map();
const waiters = new Map();
async function acquire(host) {
  for (;;) {
    const n = inflight.get(host) ?? 0;
    if (n < MAX_INFLIGHT) {
      inflight.set(host, n + 1);
      return;
    }
    await new Promise((r) => (waiters.get(host) ?? waiters.set(host, []).get(host)).push(r));
  }
}
function release(host) {
  inflight.set(host, (inflight.get(host) ?? 1) - 1);
  const w = waiters.get(host)?.shift();
  if (w) w();
}

export async function politeFetch(url, init = {}, base = globalThis.fetch) {
  const host = new URL(String(url)).host;
  const headers = new Headers(init.headers ?? {});
  if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
  for (let attempt = 0; ; attempt++) {
    await acquire(host);
    let res;
    try {
      res = await base(url, { ...init, headers });
    } finally {
      release(host);
    }
    if ((res.status === 429 || res.status === 503) && attempt < 4) {
      const ra = Number(res.headers.get("retry-after"));
      await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 1500 * 2 ** attempt));
      continue;
    }
    return res;
  }
}

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

let nextId = 1;

/** One JSON-RPC 2.0 call. Throws RpcError for an `error` answer. */
export async function jsonRpc(url, method, params = [], opts = {}) {
  const f = opts.fetch ?? politeFetch;
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": USER_AGENT },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RpcError(-32700, `HTTP ${res.status}: non-JSON answer from ${url} (${text.slice(0, 80).replace(/\s+/g, " ")})`);
  }
  if (body.error) throw new RpcError(body.error.code, body.error.message, body.error.data);
  return body.result;
}

/** JSON-RPC call that returns { result } or { error } instead of throwing. */
export async function tryRpc(url, method, params = [], opts = {}) {
  try {
    return { result: await jsonRpc(url, method, params, opts) };
  } catch (e) {
    if (e instanceof RpcError) return { error: { code: e.code, message: e.message, data: e.data } };
    return { error: { code: null, message: String(e?.message ?? e) } };
  }
}

/** REST call. Returns { status, json?, text? }; never throws on HTTP errors. */
export async function rest(base, path, opts = {}) {
  const f = opts.fetch ?? politeFetch;
  const res = await f(base.replace(/\/+$/, "") + path, {
    method: opts.body !== undefined ? "POST" : "GET",
    headers: { "content-type": "application/json", "user-agent": USER_AGENT },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, text: text.slice(0, 400) };
  }
}
