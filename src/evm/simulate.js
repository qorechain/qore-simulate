// Simulate an EVM transaction: the node answers success / revert / return data
// (eth_call, with state overrides), gas comes from eth_estimateGas or a
// binary search over eth_call, and the call tree, events and state diff come
// from the node's debug namespace when it serves one, else from a local fork.
import { tryRpc, jsonRpc, rest } from "../http.js";
import { EVM_TX_GAS_CAP } from "../config.js";
import { capabilities } from "../capabilities.js";
import { normalizeAbis } from "./decode.js";
import { normalizeFrame, collectLogs, anyPrecompile, revertOrigin } from "./calltree.js";
import { startFork, forkTraceCall } from "./fork.js";
import { classifyCall, chargedGas, hex, toBig } from "./common.js";

export async function simulateEvm(net, input, opts = {}) {
  const caps = opts.caps ?? (await capabilities(net));
  const abi = normalizeAbis(input.abi);
  const rpc = (m, p, t) => tryRpc(net.evmRpc, m, p, { timeoutMs: t ?? 30_000, fetch: opts.fetch });
  const findings = [];

  if (!input.to && !input.data) throw new Error("give `to` (a call) or `data` (contract creation)");
  let blockNumber = input.block === undefined || input.block === "latest" ? Number(await jsonRpc(net.evmRpc, "eth_blockNumber", [])) : Number(input.block);
  // The debug endpoint may sit on another endpoint set a block or two behind: pin a height both have.
  const dbgEndpoint = caps.values.debugRpc;
  if (dbgEndpoint && dbgEndpoint !== net.evmRpc && (input.block === undefined || input.block === "latest") && input.trace !== "fork" && input.trace !== "none") {
    const h = await tryRpc(dbgEndpoint, "eth_blockNumber", [], { fetch: opts.fetch });
    if (h.result && Number(h.result) < blockNumber) blockNumber = Number(h.result);
  }
  const blockTag = hex(blockNumber);
  const requestedGas = toBig(input.gas, "gas");
  if (requestedGas !== undefined && requestedGas > EVM_TX_GAS_CAP) findings.push({ level: "error", text: `gas limit ${requestedGas} is above the per-transaction cap ${EVM_TX_GAS_CAP}: the chain refuses such a transaction before it runs` });
  const gasForRun = requestedGas !== undefined && requestedGas < EVM_TX_GAS_CAP ? requestedGas : EVM_TX_GAS_CAP;
  const args = { to: input.to ?? undefined, data: input.data ?? "0x" };
  if (input.from) args.from = input.from;
  const value = toBig(input.value, "value");
  if (value) args.value = hex(value);
  const overrides = input.overrides && Object.keys(input.overrides).length ? input.overrides : undefined;
  const nodeCap = caps.values.ethCallGasCap ? BigInt(caps.values.ethCallGasCap) : undefined;

  // 1. The node's answer.
  const callParams = [{ ...args, gas: hex(gasForRun) }, blockTag];
  if (overrides) callParams.push(overrides);
  const node = classifyCall(abi, await rpc("eth_call", callParams), { nodeCap, requested: gasForRun });

  // 2. Gas.
  const gas = { txCap: EVM_TX_GAS_CAP.toString(), nodeCallCap: nodeCap?.toString() ?? null, used: null, method: null };
  if (node.status === "success") {
    if (!overrides) {
      const est = await rpc("eth_estimateGas", [args, blockTag]);
      if (est.result) Object.assign(gas, { used: BigInt(est.result).toString(), method: "eth_estimateGas" });
      else {
        const c = classifyCall(abi, est);
        if (c.admission) findings.push({ level: "warn", text: `the node would refuse this sender on the EVM lane now: [${c.admission}] ${c.message}` });
        else findings.push({ level: "info", text: `eth_estimateGas: ${est.error?.message}` });
      }
    }
    if (!gas.used) {
      const hi = nodeCap && nodeCap < gasForRun ? nodeCap : gasForRun;
      const g = await binarySearchGas(async (gl) => classifyCall(abi, await rpc("eth_call", [{ ...args, gas: hex(gl) }, blockTag, ...(overrides ? [overrides] : [])])).status === "success", 21_000n, hi);
      if (g) Object.assign(gas, { used: g.toString(), method: overrides ? "binary search over eth_call (state overrides: eth_estimateGas takes none on this node)" : "binary search over eth_call" });
    }
  }

  // 3. Trace.
  let trace = null;
  const mode = input.trace ?? "auto";
  if (mode !== "none") {
    const dbgUrl = caps.values.debugRpc ?? null;
    const nodeTraceOk = dbgUrl && (!overrides || caps.values.debugTraceOverrides);
    if (dbgUrl && overrides && !caps.values.debugTraceOverrides) findings.push({ level: "info", text: "the node's debug_traceCall ignores state overrides, so this call tree comes from the local fork" });
    // 3a. The node's own tracers (authoritative for frames and state changes).
    if (nodeTraceOk && mode !== "fork") {
      const dbg = (cfg) => tryRpc(dbgUrl, "debug_traceCall", [{ ...args, gas: hex(gasForRun) }, blockTag, cfg], { timeoutMs: 30_000, fetch: opts.fetch });
      const t = await dbg({ tracer: "callTracer", tracerConfig: { withLog: true } });
      const d = t.result ? await dbg({ tracer: "prestateTracer", tracerConfig: { diffMode: true } }) : null;
      if (t.result) {
        // The top frame's gasUsed is the gas charged for the call's limit (at least min_gas_multiplier x limit), not the gas executed.
        const tree = { ...t.result };
        delete tree.gasUsed;
        trace = { source: "node", url: dbgUrl, tree, diff: d?.result ?? null, diffSource: d?.result ? "node" : null };
        findings.push({ level: "info", text: `call tree and state changes from the node's debug_traceCall (${dbgUrl})` });
      } else findings.push({ level: "warn", text: `node debug_traceCall failed: ${t.error?.message}` });
    }
    // 3b. Local fork: the fallback, and the source of events (the node's callTracer returns no logs).
    const wantFork = caps.values.forkEngine && mode !== "node" && (!trace || !hasLogs(trace.tree));
    if (wantFork) {
      let fork;
      try {
        fork = await startFork({ forkUrl: net.evmRpc, at: { block: blockNumber } });
        const r = await forkTraceCall(fork, { ...args, gas: hex(gasForRun) }, overrides);
        if (!trace) trace = { source: "fork", tree: r.tree, diff: r.diff };
        else if (shape(r.tree) === shape(trace.tree)) {
          graftLogs(trace.tree, r.tree);
          if (r.tree.gasUsed) trace.tree.gasUsed = r.tree.gasUsed;
          trace.eventsSource = "fork";
          trace.nodeShape = "the local fork produced the same frames as the node; events and the top frame's executed gas come from the fork (the node's callTracer returns no logs and reports charged gas at the top)";
        } else trace.nodeShape = "the local fork's frames differ from the node's: the node's tree is shown, without events";
      } catch (e) {
        findings.push({ level: "warn", text: `local fork trace failed: ${e.message}` });
      } finally {
        fork?.stop();
      }
    }
    if (!trace && mode === "node" && caps.values.restTraceUrl && !overrides) trace = await restTrace(net, caps, args, gasForRun, blockNumber, findings);
    if (!trace && caps.values.restTraceUrl && !overrides) trace = await restTrace(net, caps, args, gasForRun, blockNumber, findings);
    else if (trace?.source === "fork" && !dbgUrl && caps.values.restTraceUrl && !overrides && node.status !== "out_of_gas") {
      // Cross-check the fork's tree shape against the node's own trace.
      const nt = await restTrace(net, caps, args, gasForRun, blockNumber, []);
      if (nt) trace.nodeShape = shape(nt.tree) === shape(trace.tree) ? "the node's own call tree (REST trace_call) has the same frames" : "the node's own call tree (REST trace_call) differs from the fork's: prefer the node's";
      if (nt && shape(nt.tree) !== shape(trace.tree)) trace = { ...nt, forkEvents: trace.tree };
    }
    if (!trace) findings.push({ level: "info", text: "no call tree: the node serves no debug_traceCall or REST trace_call here and no local fork engine (anvil) is installed; events need the fork because eth_call returns no logs" });
  }

  let tree = null;
  let consistency = null;
  let exceedsCap = false;
  if (trace) {
    const pre = new Set((caps.values.activePrecompiles ?? []).map((a) => a.toLowerCase()));
    tree = normalizeFrame(abi, trace.tree, pre);
    const forkStatus = !tree.error ? "success" : /out of gas/i.test(tree.error) ? "out_of_gas" : /revert/i.test(tree.error) ? "reverted" : "error";
    const forkGas = tree.gasUsed ? BigInt(tree.gasUsed) : null;
    if (trace.nodeShape) findings.push({ level: "info", text: trace.nodeShape });
    if (trace.source === "node") {
      if (node.status === forkStatus) consistency = { match: true, text: `node debug trace (${trace.url})` };
      else if (node.status === "out_of_gas" && node.nodeCapped && forkStatus === "success") consistency = { match: true, text: `the eth_call endpoint stopped at its ${nodeCap} gas ceiling; the node's debug trace (ceiling ${caps.values.debugGasCap ?? gasForRun}) completed` };
      else if (node.status === "out_of_gas" && node.nodeCapped && forkStatus === "out_of_gas") {
        consistency = { match: true, text: `out of gas on the eth_call endpoint (${nodeCap}) and in the node's debug trace (${gasForRun})` };
        exceedsCap = gasForRun >= EVM_TX_GAS_CAP;
        if (exceedsCap) findings.push({ level: "error", text: `needs more than the per-transaction cap ${EVM_TX_GAS_CAP}: the chain cannot run it as one transaction` });
      } else consistency = { match: false, text: `eth_call says ${node.status} but the node's debug trace says ${forkStatus}` };
    }
    if (trace.source === "fork") {
      if (node.status === "out_of_gas" && forkStatus === "out_of_gas" && node.nodeCapped) {
        consistency = { match: true, text: `both ran out of gas: the node at its ${nodeCap} RPC ceiling, the fork at ${gasForRun}` };
        exceedsCap = gasForRun >= EVM_TX_GAS_CAP;
        if (exceedsCap) findings.push({ level: "error", text: `needs more than the per-transaction cap ${EVM_TX_GAS_CAP}: the chain cannot run it as one transaction` });
      } else if (node.status === forkStatus && (node.status !== "success" || (node.returnData ?? "0x") === (trace.tree.output ?? "0x"))) consistency = { match: true, text: "the local fork reproduced the node's result" };
      else if (node.status === "out_of_gas" && forkStatus === "success" && nodeCap && forkGas > nodeCap) consistency = { match: true, text: `the node ran out of its ${nodeCap} RPC gas ceiling; the fork (ceiling ${gasForRun}) completed with ${forkGas} gas` };
      else consistency = { match: false, text: `the node says ${node.status} but the local fork says ${forkStatus}: treat the call tree as approximate (native-lane state or a QoreChain precompile the fork cannot emulate)` };
      if (anyPrecompile(tree)) findings.push({ level: "warn", text: "the call reaches a QoreChain precompile; the local fork does not emulate precompiles, so frames below it are approximate (the node's result above is authoritative)" });
    }
    if (!gas.used && forkGas && (node.status === "success" || (node.status === "out_of_gas" && forkStatus === "success"))) Object.assign(gas, { used: forkGas.toString(), method: "local fork execution" });
    if (node.status === "reverted" && forkGas) gas.usedUntilRevert = forkGas.toString();
    if (overrides && forkGas && gas.used && node.status === "success") {
      gas.forkUsed = forkGas.toString();
      const nodeUsed = BigInt(gas.used);
      const diff = forkGas > nodeUsed ? forkGas - nodeUsed : nodeUsed - forkGas;
      if (diff * 100n > nodeUsed) {
        findings.push({ level: "info", text: `with state overrides the node and the fork price storage writes differently (node ${nodeUsed}, fork ${forkGas}); without overrides the chain prices like the fork, so the higher figure is used` });
        if (forkGas > nodeUsed) gas.used = forkGas.toString();
      }
    }
  }

  if (gas.used) {
    const used = BigInt(gas.used);
    gas.percentOfTxCap = Number((used * 10_000n) / EVM_TX_GAS_CAP) / 100;
    gas.fitsTxCap = used <= EVM_TX_GAS_CAP;
    gas.fitsNodeCallCap = nodeCap ? used <= nodeCap : null;
    const rec = (used * 12n) / 10n;
    gas.recommendedLimit = (rec > EVM_TX_GAS_CAP ? EVM_TX_GAS_CAP : rec).toString();
    gas.chargedAtRecommended = chargedGas(used, gas.recommendedLimit, caps.values.minGasMultiplier).toString();
    if (requestedGas) gas.chargedAtRequested = chargedGas(used, requestedGas, caps.values.minGasMultiplier).toString();
    if (!gas.fitsTxCap) findings.push({ level: "error", text: `needs ${used} gas, above the per-transaction cap ${EVM_TX_GAS_CAP}: the chain cannot run it as one transaction` });
    else if (nodeCap && used > nodeCap) findings.push({ level: "warn", text: `needs ${used} gas: fits the chain cap but not the node's eth_call / eth_estimateGas ceiling (${nodeCap}); wallets that estimate on this node will fail` });
  }
  if (caps.values.minGasMultiplier && Number(caps.values.minGasMultiplier) > 0) findings.push({ level: "info", text: `the chain charges at least ${Number(caps.values.minGasMultiplier) * 100}% of the gas limit (min_gas_multiplier), so an oversized limit costs fees` });
  if (node.status === "out_of_gas" && node.nodeCapped) findings.push({ level: "warn", text: `the node stopped at its RPC gas ceiling (${nodeCap}), not at the chain cap` });

  const status = exceedsCap ? "exceeds_tx_cap" : node.status === "out_of_gas" && consistency?.match && tree && !tree.error ? "success_above_node_cap" : node.status;
  const origin = tree ? revertOrigin(tree) : null;
  return {
    kind: "evm-simulation",
    network: net.name,
    block: blockNumber,
    request: { ...args, gas: requestedGas?.toString() ?? null, overrides: overrides ?? null },
    status,
    node,
    revert: node.revert ?? (origin?.revert ? origin.revert : null),
    revertFrame: origin ? { path: origin.path, to: origin.to, function: origin.call?.function ?? origin.call?.selector ?? null } : null,
    gas,
    trace: tree ? { source: trace.source, url: trace.url ?? null, eventsSource: trace.eventsSource ?? (trace.source === "fork" ? "fork" : null), consistency, root: tree, events: collectLogs(tree), stateDiff: trace.diff } : null,
    findings,
  };
}

/** Call tree from the node's REST gateway (cosmos/evm TraceCall). No logs, no overrides. */
async function restTrace(net, caps, args, gas, blockNumber, findings) {
  const q = new URLSearchParams({
    args: Buffer.from(JSON.stringify({ ...args, gas: hex(gas) })).toString("base64"),
    "trace_config.tracer": "callTracer",
    chain_id: String(net.evmChainId ?? 9800),
    block_number: String(blockNumber),
    gas_cap: gas.toString(),
  });
  const get = () => rest(caps.values.restTraceUrl, `/cosmos/evm/vm/v1/trace_call?${q}`, { timeoutMs: 120_000 }).catch((e) => ({ status: 0, text: String(e) }));
  let r = await get();
  // The second endpoint set can trail the first by a few blocks: use its latest.
  if (/must be less than or equal to current height/.test(r.json?.message ?? "")) {
    q.delete("block_number");
    r = await get();
    if (r.json?.data) findings.push({ level: "info", text: `the trace endpoint was behind block ${blockNumber}; its call tree is from its latest block` });
  }
  if (r.status !== 200 || !r.json?.data) {
    findings.push({ level: "warn", text: `node REST trace failed: ${r.json?.message ?? `HTTP ${r.status}`}` });
    return null;
  }
  const tree = JSON.parse(Buffer.from(r.json.data, "base64").toString("utf8"));
  // The top frame reports the gas charged for the call's limit, not the gas executed.
  delete tree.gasUsed;
  findings.push({ level: "info", text: `call tree from the node's own trace (${caps.values.restTraceUrl}); it carries no events, and the node caps it at its RPC gas ceiling` });
  return { source: "node-rest", tree, diff: null };
}

export const hasLogs = (t) => !!(t.logs?.length || (t.calls ?? []).some(hasLogs));

/** Copy logs from the fork's frames onto the node's frames (same shape). */
export function graftLogs(nodeFrame, forkFrame) {
  if (forkFrame.logs?.length) nodeFrame.logs = forkFrame.logs;
  (nodeFrame.calls ?? []).forEach((c, i) => graftLogs(c, forkFrame.calls[i]));
}

const shape = (t) => `${t.type}:${(t.to ?? "").toLowerCase()}:${(t.input ?? "").slice(0, 10)}:${t.error ? "E" : ""}[${(t.calls ?? []).map(shape).join(",")}]`;

/** Smallest gas limit in [lo, hi] for which ok(gas) holds, within 1.5% (as geth does). */
export async function binarySearchGas(ok, lo, hi) {
  if (!(await ok(hi))) return null;
  let low = lo - 1n;
  let high = hi;
  while (high - low > 1n && (high - low) * 1000n > high * 15n) {
    const mid = (low + high) / 2n;
    if (await ok(mid)) high = mid;
    else low = mid;
  }
  return high;
}
