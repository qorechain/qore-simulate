// Probe what a node actually serves for simulation and tracing. Every answer is
// kept raw next to the conclusion, so a report can quote it.
import { execFileSync } from "node:child_process";
import { tryRpc, rest } from "./http.js";

const PROBE_ADDR = "0x5151515151515151515151515151515151515151";
const ZERO_FROM = "0x0000000000000000000000000000000000000001";
// GAS PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN: returns gasleft() at entry.
const GASLEFT_CODE = "0x5a60005260206000f3";
// PUSH1 0x2a PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN
const RET42_CODE = "0x602a60005260206000f3";

const absent = (r) => r.error && r.error.code === -32601;
const tooManyArgs = (r) => r.error && /too many arguments/i.test(r.error.message);

/** Which node configuration would turn a missing feature on. */
export const NODE_ASKS = {
  debug_traceTransaction: 'add "debug" to app.toml [json-rpc] api (eth,net,web3,debug) on a dedicated, rate-limited trace node',
  debug_traceCall: 'add "debug" to app.toml [json-rpc] api; note the node\'s debug_traceCall takes no state overrides, so override traces still need the local fork engine',
  eth_simulateV1: "not implemented by the node's EVM JSON-RPC server; needs a node software change, no config switch",
  trace_namespace: "the parity-style trace_* namespace is not implemented by the node software; no config switch",
  eth_estimateGas_overrides: "the node's eth_estimateGas takes no state-override argument; needs a node software change (the tool binary-searches eth_call instead)",
  eth_call_block_overrides: "the node's eth_call takes no block-override argument; needs a node software change",
  eth_call_gas_cap: "set app.toml [json-rpc] gas-cap = 16777216 so eth_call and eth_estimateGas can simulate up to the per-transaction cap",
  debug_alt: 'add "debug" to app.toml [json-rpc] api on one rate-limited testnet trace endpoint',
  debug_traceCall_overrides: "the node's debug_traceCall ignores stateOverrides; needs a node software change (the tool traces override calls on the local fork)",
  debug_erc7562: "not needed by the simulator (refused unless json-rpc.enable-unbudgeted-tracers)",
  rest_trace_alt: "serve /cosmos/evm/vm/v1/trace_* on one public REST endpoint (rate-limited)",
  rest_trace: "the public REST edge blocks /cosmos/evm/vm/v1/trace_*; allow it (rate-limited) or publish a trace endpoint",
  rest_eth_call: "the public REST gateway refuses /cosmos/evm/vm/v1/eth_call and estimate_gas (query not available on this endpoint); JSON-RPC eth_call covers it",
  grpc_public: "no public gRPC endpoint was found; optional, REST and JSON-RPC cover the simulator",
};

export async function probeCapabilities(net, opts = {}) {
  const f = { fetch: opts.fetch, timeoutMs: opts.timeoutMs ?? 20_000 };
  const evm = (m, p) => tryRpc(net.evmRpc, m, p, f);
  const items = [];
  const add = (id, label, supported, detail, raw) => items.push({ id, label, supported, detail, raw, ...(supported ? {} : NODE_ASKS[id] ? { ask: NODE_ASKS[id] } : {}) });
  const values = {};

  const [chainId, head, modules] = await Promise.all([evm("eth_chainId", []), evm("eth_blockNumber", []), evm("rpc_modules", [])]);
  values.evmChainId = chainId.result ? Number(chainId.result) : null;
  values.head = head.result ? Number(head.result) : null;
  values.rpcModules = modules.result ?? null;
  add("rpc_modules", "JSON-RPC namespaces served", !!modules.result, modules.result ? Object.keys(modules.result).join(", ") : modules.error?.message, modules);

  const call0 = { from: ZERO_FROM, to: PROBE_ADDR, data: "0x" };
  const [dtt, dtc, sim, trc, trt, ots] = await Promise.all([
    evm("debug_traceTransaction", ["0x" + "00".repeat(32), { tracer: "callTracer" }]),
    evm("debug_traceCall", [call0, "latest", { tracer: "callTracer" }]),
    evm("eth_simulateV1", [{ blockStateCalls: [{ calls: [call0] }] }, "latest"]),
    evm("trace_call", [call0, ["trace"], "latest"]),
    evm("trace_transaction", ["0x" + "00".repeat(32)]),
    evm("ots_getApiLevel", []),
  ]);
  add("debug_traceTransaction", "debug_traceTransaction (callTracer / prestateTracer / struct logs)", !absent(dtt), absent(dtt) ? "method not available" : "served", dtt);
  add("debug_traceCall", "debug_traceCall", !absent(dtc), absent(dtc) ? "method not available" : "served", dtc);
  // Debug tracing: this endpoint, else the other endpoint set of the same chain.
  values.debugRpc = !absent(dtc) && !dtc.error?.message?.match(/not available|does not exist/) ? net.evmRpc : null;
  if (!values.debugRpc && net.alt?.evmRpc && net.alt.evmRpc !== net.evmRpc) {
    const alt = await tryRpc(net.alt.evmRpc, "debug_traceCall", [call0, "latest", { tracer: "callTracer" }], f);
    if (alt.result) values.debugRpc = net.alt.evmRpc;
    add("debug_alt", `debug_traceCall on the second endpoint set (${net.alt.evmRpc})`, !!alt.result, alt.result ? "served" : alt.error?.message ?? "no answer", alt);
  }
  if (values.debugRpc) {
    const dbg = (m, p) => tryRpc(values.debugRpc, m, p, f);
    const [tx, blk, ovr, gasc, e7562] = await Promise.all([
      dbg("debug_traceTransaction", ["0x" + "00".repeat(32), { tracer: "callTracer" }]),
      dbg("debug_traceBlockByNumber", ["latest", { tracer: "callTracer" }]),
      dbg("debug_traceCall", [{ from: ZERO_FROM, to: PROBE_ADDR, data: "0x" }, "latest", { tracer: "callTracer", stateOverrides: { [PROBE_ADDR]: { code: RET42_CODE } } }]),
      dbg("debug_traceCall", [{ from: ZERO_FROM, to: PROBE_ADDR, data: "0x", gas: "0x1000000" }, "latest", { tracer: "callTracer", stateOverrides: {} }]),
      dbg("debug_traceCall", [call0, "latest", { tracer: "erc7562Tracer" }]),
    ]);
    values.debugTraceTx = !absent(tx);
    values.debugTraceOverrides = /^0x0*2a$/i.test(ovr.result?.output ?? "");
    values.debugGasCap = gasc.result?.gas ? Number(BigInt(gasc.result.gas)) : null;
    add("debug_traceTransaction_used", `debug_traceTransaction on ${values.debugRpc}`, values.debugTraceTx, values.debugTraceTx ? `served (${tx.error?.message ?? "ok"})` : "method not available", tx);
    add("debug_traceBlockByNumber", `debug_traceBlockByNumber on ${values.debugRpc}`, !absent(blk), absent(blk) ? "method not available" : "served", blk);
    add("debug_traceCall_overrides", "debug_traceCall honours state overrides", values.debugTraceOverrides, values.debugTraceOverrides ? "code override honoured" : "accepted but ignored (the override did not change the result): override traces use the local fork", ovr);
    add("debug_erc7562", "erc7562Tracer", !e7562.error, e7562.error?.message ?? "served", e7562);
  }
  add("eth_simulateV1", "eth_simulateV1", !absent(sim), absent(sim) ? "method not available" : "served", sim);
  add("trace_namespace", "trace_* namespace (trace_call, trace_transaction)", !(absent(trc) && absent(trt)), absent(trc) ? "method not available" : "served", { trace_call: trc, trace_transaction: trt });
  add("ots_namespace", "ots_* (Otterscan) namespace", !absent(ots), absent(ots) ? "method not available" : "served", ots);

  const ov = await evm("eth_call", [{ to: PROBE_ADDR, data: "0x" }, "latest", { [PROBE_ADDR]: { code: RET42_CODE } }]);
  const ovOk = !!ov.result && BigInt(ov.result) === 42n;
  add("eth_call_state_overrides", "eth_call with state overrides (code, balance, state, stateDiff)", ovOk, ovOk ? "code override honoured" : ov.error?.message, ov);

  const gl = await evm("eth_call", [{ to: PROBE_ADDR, data: "0x", gas: "0x1000000" }, "latest", { [PROBE_ADDR]: { code: GASLEFT_CODE } }]);
  if (gl.result) {
    // gasleft at entry = cap - 21000 intrinsic - 2 (GAS opcode).
    const cap = Number(BigInt(gl.result)) + 21_002;
    values.ethCallGasCap = cap;
    add("eth_call_gas_cap", "eth_call / eth_estimateGas gas ceiling (json-rpc gas-cap)", cap >= 16_777_216, `asked for 16,777,216 gas, the node ran the call with ${cap.toLocaleString("en-US")}`, gl);
  }

  const bo = await evm("eth_call", [{ to: PROBE_ADDR, data: "0x" }, "latest", {}, { number: "0x1" }]);
  add("eth_call_block_overrides", "eth_call with block overrides", !tooManyArgs(bo), bo.error?.message ?? "accepted", bo);

  const eo = await evm("eth_estimateGas", [{ to: PROBE_ADDR, data: "0x" }, "latest", { [PROBE_ADDR]: { code: RET42_CODE } }]);
  add("eth_estimateGas_overrides", "eth_estimateGas with state overrides", !tooManyArgs(eo), eo.error?.message ?? "accepted", eo);

  const [estNoFrom, estFrom] = await Promise.all([
    evm("eth_estimateGas", [{ to: PROBE_ADDR, data: "0x" }]),
    evm("eth_estimateGas", [{ from: ZERO_FROM, to: PROBE_ADDR, data: "0x" }]),
  ]);
  add("eth_estimateGas", "eth_estimateGas", !!estNoFrom.result, estNoFrom.result ? `served (${Number(estNoFrom.result)} gas for a plain call)` : estNoFrom.error?.message, estNoFrom);
  values.estimateGasSenderCheck = !!estFrom.error && /pqc|post-quantum|window/i.test(estFrom.error.message);
  add("eth_estimateGas_sender_check", "eth_estimateGas applies the EVM-lane admission check to `from`", values.estimateGasSenderCheck, estFrom.error?.message ?? "no sender check seen", estFrom);

  const old = await evm("eth_getBalance", [ZERO_FROM, "0x1"]);
  const low = /lowest height is (\d+)/.exec(old.error?.message ?? "");
  values.lowestHeight = low ? Number(low[1]) : null;
  add("historical_state", "historical state for replays (pruning)", true, low ? `state kept from height ${low[1]} (head ${values.head})` : old.error?.message ?? "archive", old);

  // REST side.
  const enc = (o) => encodeURIComponent(Buffer.from(JSON.stringify(o)).toString("base64"));
  const [rTrace, rCall, rSim, rParams, rFee, rPqc] = await Promise.all([
    rest(net.rest, `/cosmos/evm/vm/v1/trace_call?args=${enc(call0)}&trace_config.tracer=callTracer`, f).catch((e) => ({ status: 0, text: String(e) })),
    rest(net.rest, `/cosmos/evm/vm/v1/eth_call?args=${enc(call0)}`, f).catch((e) => ({ status: 0, text: String(e) })),
    rest(net.rest, "/cosmos/tx/v1beta1/simulate", { ...f, body: {} }).catch((e) => ({ status: 0, text: String(e) })),
    rest(net.rest, "/cosmos/evm/vm/v1/params", f).catch(() => ({})),
    rest(net.rest, "/cosmos/evm/feemarket/v1/params", f).catch(() => ({})),
    rest(net.rest, "/qorechain/pqc/v1/params", f).catch(() => ({})),
  ]);
  const short = (r) => ({ status: r.status, body: r.json ?? (r.text ? `${r.text.slice(0, 120)}...` : undefined) });
  const traceOk = rTrace.status === 200 && !!rTrace.json?.data;
  values.restTraceUrl = traceOk ? net.rest : null;
  // The other endpoint set of the same chain may serve what this one refuses.
  if (!traceOk && net.alt?.rest && net.alt.rest !== net.rest) {
    const t2 = await rest(net.alt.rest, `/cosmos/evm/vm/v1/trace_call?args=${enc(call0)}&trace_config.tracer=callTracer`, f).catch(() => ({ status: 0 }));
    if (t2.status === 200 && t2.json?.data) values.restTraceUrl = net.alt.rest;
    add("rest_trace_alt", `REST trace_call on the second endpoint set (${net.alt.rest})`, !!values.restTraceUrl, values.restTraceUrl ? "served: node call trees (no logs; gas ceiling 5,000,000; the top frame reports charged gas)" : t2.json?.message ?? `HTTP ${t2.status}`, short(t2));
  }
  add("rest_trace", "REST /cosmos/evm/vm/v1/trace_call (gRPC gateway)", traceOk, traceOk ? "served" : rTrace.json?.message ?? `HTTP ${rTrace.status} from the edge (${/Cloudflare|blocked/i.test(rTrace.text ?? "") ? "blocked by the web firewall" : "not JSON"})`, short(rTrace));
  const callOk = rCall.status === 200;
  add("rest_eth_call", "REST /cosmos/evm/vm/v1/eth_call", callOk, callOk ? "served" : rCall.json?.message ?? `HTTP ${rCall.status}`, short(rCall));
  const simOk = /empty txBytes/i.test(rSim.json?.message ?? "");
  add("native_simulate", "REST POST /cosmos/tx/v1beta1/simulate", simOk, simOk ? "served (an empty request is answered with a validation error)" : rSim.json?.message ?? `HTTP ${rSim.status}`, short(rSim));

  values.activePrecompiles = rParams.json?.params?.active_static_precompiles ?? [];
  values.minGasMultiplier = rFee.json?.params?.min_gas_multiplier ?? null;
  values.minGasPrice = rFee.json?.params?.min_gas_price ?? null;
  values.pqcHybridMode = rPqc.json?.params?.hybrid_signature_mode_name ?? null;
  values.pqcClassicalFallback = rPqc.json?.params?.allow_classical_fallback ?? null;

  values.forkEngine = localForkEngine();
  add("fork_engine", "local fork engine (anvil) for call trees", !!values.forkEngine, values.forkEngine ? `found ${values.forkEngine}` : "anvil not found on PATH: install Foundry (foundryup) for call trees and events", null);

  return { network: net.name, evmRpc: net.evmRpc, rest: net.rest, probedAt: new Date().toISOString(), items, values };
}

export function localForkEngine() {
  try {
    return execFileSync(process.env.QORE_SIM_ANVIL ?? "anvil", ["--version"], { encoding: "utf8", timeout: 10_000 }).split("\n")[0].trim();
  } catch {
    return null;
  }
}

/** Cached per process and per endpoint. */
const cache = new Map();
export function capabilities(net, opts = {}) {
  const key = `${net.evmRpc}|${net.rest}`;
  if (!cache.has(key) || opts.refresh) cache.set(key, probeCapabilities(net, opts));
  return cache.get(key);
}
