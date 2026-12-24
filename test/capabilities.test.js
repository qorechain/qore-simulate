import { test } from "node:test";
import assert from "node:assert/strict";
import { probeCapabilities } from "../src/capabilities.js";

// A fake node that answers like diana did on 2026-12-22 (see probes/).
function dianaLike() {
  return async (url, init) => {
    const u = String(url);
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (u.startsWith("http://dbg")) {
      // Second endpoint set: debug served like evm-testnet-2 on 2026-12-22.
      const { method, params, id } = JSON.parse(init.body);
      const ok = (result) => json({ jsonrpc: "2.0", id, result });
      const err = (code, message) => json({ jsonrpc: "2.0", id, error: { code, message } });
      if (method === "debug_traceTransaction") return err(-32000, `tx not found, hash: ${params[0]}`);
      if (method === "debug_traceBlockByNumber") return ok([]);
      if (method === "debug_traceCall") {
        if (params[2]?.tracer === "erc7562Tracer") return err(-32000, 'tracer "erc7562Tracer" is not served on this node');
        return ok({ type: "CALL", gas: params[0].gas ?? "0x1000000", output: "0x" }); // stateOverrides ignored
      }
      return err(-32601, "no");
    }
    if (u.startsWith("http://evm")) {
      const { method, params, id } = JSON.parse(init.body);
      const err = (code, message, data) => json({ jsonrpc: "2.0", id, error: { code, message, data } });
      const ok = (result) => json({ jsonrpc: "2.0", id, result });
      if (/^(debug_|trace_|ots_|eth_simulateV1)/.test(method)) return err(-32601, `the method ${method} does not exist/is not available`);
      switch (method) {
        case "eth_chainId": return ok("0x2648");
        case "eth_blockNumber": return ok("0xbb2d24");
        case "rpc_modules": return ok({ eth: "1.0", net: "1.0", web3: "1.0" });
        case "eth_call":
          if (params.length > 3) return err(-32602, "too many arguments, want at most 3");
          if (params[2] && Object.values(params[2])[0]?.code === "0x5a60005260206000f3") return ok("0x" + (5_000_000 - 21_002).toString(16).padStart(64, "0"));
          if (params[2]) return ok("0x" + "2a".padStart(64, "0"));
          return ok("0x");
        case "eth_estimateGas":
          if (params.length > 2) return err(-32602, "too many arguments, want at most 2");
          if (params[0].from) return err(-32000, "rpc error: code = Unknown desc = codespace pqc code 26: no open EVM authorisation window");
          return ok("0x5244");
        case "eth_getBalance": return err(-32000, "height 1 is not available, lowest height is 8790799");
      }
      return err(-32601, "no");
    }
    if (u.includes("/trace_call")) return new Response("<html>Sorry, you have been blocked</html>", { status: 403 });
    if (u.includes("/eth_call")) return json({ code: 7, message: "query not available on this endpoint" }, 501);
    if (u.endsWith("/simulate")) return json({ code: 3, message: "empty txBytes is not allowed" }, 400);
    if (u.includes("feemarket")) return json({ params: { min_gas_multiplier: "0.5", min_gas_price: "0.1" } });
    if (u.includes("/pqc/v1/params")) return json({ params: { hybrid_signature_mode_name: "required", allow_classical_fallback: false } });
    if (u.includes("/vm/v1/params")) return json({ params: { active_static_precompiles: ["0x0000000000000000000000000000000000000800"] } });
    return json({}, 404);
  };
}

test("capability probe reads a diana-like node correctly", async () => {
  const c = await probeCapabilities({ name: "testnet", evmRpc: "http://evm", rest: "http://rest" }, { fetch: dianaLike() });
  const s = Object.fromEntries(c.items.map((i) => [i.id, i.supported]));
  assert.equal(s.debug_traceTransaction, false);
  assert.equal(s.debug_traceCall, false);
  assert.equal(s.eth_simulateV1, false);
  assert.equal(s.trace_namespace, false);
  assert.equal(s.eth_call_state_overrides, true);
  assert.equal(s.eth_call_gas_cap, false);
  assert.equal(s.eth_estimateGas_overrides, false);
  assert.equal(s.eth_estimateGas_sender_check, true);
  assert.equal(s.rest_trace, false);
  assert.equal(s.native_simulate, true);
  assert.equal(c.values.ethCallGasCap, 5_000_000);
  assert.equal(c.values.lowestHeight, 8_790_799);
  assert.equal(c.values.minGasMultiplier, "0.5");
  assert.match(c.items.find((i) => i.id === "debug_traceCall").ask, /json-rpc\] api/);
  assert.match(c.items.find((i) => i.id === "eth_call_gas_cap").ask, /gas-cap = 16777216/);
});

test("capability probe finds the debug tracer on the second endpoint set", async () => {
  const c = await probeCapabilities({ name: "testnet", evmRpc: "http://evm", rest: "http://rest", alt: { evmRpc: "http://dbg", rest: "http://rest" } }, { fetch: dianaLike() });
  const s = Object.fromEntries(c.items.map((i) => [i.id, i.supported]));
  assert.equal(s.debug_traceCall, false);
  assert.equal(s.debug_alt, true);
  assert.equal(c.values.debugRpc, "http://dbg");
  assert.equal(c.values.debugTraceTx, true);
  assert.equal(c.values.debugTraceOverrides, false);
  assert.equal(c.values.debugGasCap, 16_777_216);
  assert.equal(s.debug_erc7562, false);
});
