import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { makeHandler } from "../web/server.js";
import { parseArgs } from "../src/args.js";
import { encodeCall } from "../src/inputs.js";
import { readFileSync } from "node:fs";

const net = { name: "testnet", evmRpc: "http://127.0.0.1:1", rest: "http://127.0.0.1:1", rpc: "http://127.0.0.1:1", chainId: "qorechain-diana" };

async function withServer(fn) {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  srv.on("request", makeHandler(net, { port }));
  try {
    await fn(port);
  } finally {
    srv.close();
  }
}

test("UI server: serves the page, refuses foreign hosts, non-JSON posts and unknown routes", async () => {
  await withServer(async (port) => {
    const base = `http://127.0.0.1:${port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /QORE/);
    // fetch drops a custom Host header, so use a raw request (DNS-rebinding case).
    const status = await new Promise((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: "/", headers: { host: "evil.example:80" } }, (res) => resolve(res.statusCode));
      r.on("error", reject);
      r.end();
    });
    assert.equal(status, 403);
    assert.equal((await fetch(`${base}/api/evm/tx`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    const bad = await fetch(`${base}/api/evm/tx`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hash: "nothex" }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /0x followed by 64 hex/);
  });
});

test("argument parsing and ABI call encoding", () => {
  const a = parseArgs(["evm", "call", "--to", "0x1", "--abi", "a.json", "--abi", "b.json", "--json", "--evm-rpc=http://x"]);
  assert.deepEqual(a._, ["evm", "call"]);
  assert.deepEqual(a.abi, ["a.json", "b.json"]);
  assert.equal(a.json, true);
  assert.equal(a.evmRpc, "http://x");
  const router = JSON.parse(readFileSync(new URL("./fixtures/Router.json", import.meta.url)));
  assert.equal(encodeCall([router], "route", ["3"]), "0xb980c78f0000000000000000000000000000000000000000000000000000000000000003");
  assert.throws(() => encodeCall([router], "route", []), /no function/);
});
