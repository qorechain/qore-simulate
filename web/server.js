// Local web UI for qore-sim. Binds to 127.0.0.1 only; accepts no keys or
// mnemonics (signed native txs come in as bytes); refuses foreign Host headers
// (DNS rebinding) and non-JSON POSTs (cross-site form posts).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { capabilities } from "../src/capabilities.js";
import { simulateEvm } from "../src/evm/simulate.js";
import { traceEvmTx } from "../src/evm/trace-tx.js";
import { simulateNative, nativeTx } from "../src/native/simulate.js";
import { encodeCall } from "../src/inputs.js";

const MAX_BODY = 4 * 1024 * 1024;
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const parseMaybe = (v) => (typeof v === "string" && /^\s*[[{]/.test(v) ? JSON.parse(v) : v);

export function makeHandler(net, opts = {}) {
  const page = readFileSync(new URL("./index.html", import.meta.url));
  const allowedHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);
  const api = {
    "GET /api/caps": () => capabilities(net, { refresh: false }),
    "POST /api/evm/simulate": (b) => {
      const abi = b.abi ? [parseMaybe(b.abi)] : [];
      const data = b.fn ? encodeCall(abi, b.fn, b.args ? parseMaybe(b.args) : []) : b.data;
      return simulateEvm(net, { from: b.from || undefined, to: b.to || undefined, data, value: b.value || undefined, gas: b.gas || undefined, block: b.block || undefined, overrides: b.overrides ? parseMaybe(b.overrides) : undefined, abi, trace: b.trace || "auto" });
    },
    "POST /api/evm/tx": (b) => traceEvmTx(net, String(b.hash ?? "").trim(), { abi: b.abi ? [parseMaybe(b.abi)] : [], trace: b.trace || "auto" }),
    "POST /api/native/simulate": (b) => simulateNative(net, b.txBytes ? { txBytes: b.txBytes } : { signer: b.signer, messages: parseMaybe(b.messages), fee: b.gas ? { gas: b.gas, amount: b.fee ? [{ denom: "uqor", amount: String(b.fee) }] : [] } : undefined }),
    "POST /api/native/tx": (b) => nativeTx(net, String(b.hash ?? "").trim()),
  };
  return async (req, res) => {
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'" });
      res.end(body);
    };
    if (opts.port && !allowedHosts.has(req.headers.host)) return send(403, json({ error: "forbidden host" }));
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/") return send(200, page, "text/html; charset=utf-8");
    const route = api[`${req.method} ${url.pathname}`];
    if (!route) return send(404, json({ error: "not found" }));
    let body = {};
    if (req.method === "POST") {
      if (!/^application\/json/.test(req.headers["content-type"] ?? "")) return send(415, json({ error: "send application/json" }));
      let size = 0;
      const chunks = [];
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) return send(413, json({ error: "request too large" }));
        chunks.push(c);
      }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        return send(400, json({ error: "invalid JSON" }));
      }
    }
    try {
      send(200, json(await route(body)));
    } catch (e) {
      send(400, json({ error: e.message }));
    }
  };
}

export function startUi(net, { port = 8787 } = {}) {
  const server = createServer(makeHandler(net, { port }));
  server.listen(port, "127.0.0.1", () => console.log(`qore-sim UI on http://127.0.0.1:${port} (${net.name}; Ctrl-C to stop)`));
  return server;
}
