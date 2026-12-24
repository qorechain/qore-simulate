// Debug a mined EVM transaction by hash: the receipt and its logs are
// authoritative; the revert reason comes from re-running the call on the
// node at the parent block; the call tree comes from the node's debug
// namespace, else from a local fork that replays the block up to the tx.
import { jsonRpc, tryRpc } from "../http.js";
import { EVM_TX_GAS_CAP } from "../config.js";
import { capabilities } from "../capabilities.js";
import { normalizeAbis, decodeLog, decodeCall, decodeRevert } from "./decode.js";
import { normalizeFrame, collectLogs, anyPrecompile, revertOrigin } from "./calltree.js";
import { startFork, forkReplayTx } from "./fork.js";
import { classifyCall, chargedGas, hex } from "./common.js";

export async function traceEvmTx(net, hash, input = {}, opts = {}) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("an EVM tx hash is 0x followed by 64 hex characters");
  const caps = opts.caps ?? (await capabilities(net));
  const abi = normalizeAbis(input.abi);
  const [tx, receipt] = await Promise.all([jsonRpc(net.evmRpc, "eth_getTransactionByHash", [hash]), jsonRpc(net.evmRpc, "eth_getTransactionReceipt", [hash])]);
  if (!tx || !receipt) throw new Error(`no EVM transaction ${hash} on ${net.name} (for a native transaction use: qore-sim native tx <hash>)`);
  const blockNumber = Number(receipt.blockNumber);
  const block = await jsonRpc(net.evmRpc, "eth_getBlockByNumber", [receipt.blockNumber, false]);
  const findings = [];
  const status = receipt.status === "0x1" ? "success" : "reverted";
  const gasUsed = BigInt(receipt.gasUsed);
  const gasLimit = BigInt(tx.gas);
  const price = BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? 0);

  // Revert reason: the same call on the node at the parent block.
  let revert = null;
  if (status === "reverted") {
    const parent = blockNumber - 1;
    if (caps.values.lowestHeight && parent < caps.values.lowestHeight) findings.push({ level: "warn", text: `the parent block ${parent} is pruned on this node (state kept from ${caps.values.lowestHeight}): no revert reason` });
    else {
      const r = classifyCall(abi, await tryRpc(net.evmRpc, "eth_call", [{ from: tx.from, to: tx.to ?? undefined, data: tx.input, value: tx.value, gas: tx.gas }, hex(parent)]));
      if (r.status === "reverted") revert = { ...r.revert, source: "eth_call at the parent block" };
      else findings.push({ level: "info", text: `re-running the call at the parent block gives "${r.status}", so the revert depended on an earlier transaction in the same block` });
    }
  }

  // Native-lane transactions in the same block are not replayed by the fork.
  const evmCount = Array.isArray(block.transactions) ? block.transactions.length : null;
  let nativeCount = null;
  try {
    const cb = await jsonRpc(net.rpc, "block", { height: String(blockNumber) });
    nativeCount = (cb?.block?.data?.txs?.length ?? 0) - (evmCount ?? 0);
  } catch {
    /* consensus RPC optional */
  }

  let trace = null;
  const mode = input.trace ?? "auto";
  if (mode !== "none") {
    const dbgUrl = caps.values.debugTraceTx ? caps.values.debugRpc : caps.items.find((i) => i.id === "debug_traceTransaction")?.supported ? net.evmRpc : null;
    if (dbgUrl && mode !== "fork") {
      const dbg = (cfg) => tryRpc(dbgUrl, "debug_traceTransaction", [hash, cfg], { timeoutMs: 30_000 });
      const t = await dbg({ tracer: "callTracer", tracerConfig: { withLog: true } });
      const d = t.result ? await dbg({ tracer: "prestateTracer", tracerConfig: { diffMode: true } }) : null;
      if (t.result) {
        const tree = { ...t.result };
        // The node's top-frame gasUsed is not the executed gas (0 for a revert); the receipt carries the charged gas.
        delete tree.gasUsed;
        trace = { source: "node", url: dbgUrl, tree, diff: d?.result ?? null };
        findings.push({ level: "info", text: `call tree and state changes from the node's debug_traceTransaction (${dbgUrl}); events from the receipt` });
      } else findings.push({ level: "warn", text: `node debug_traceTransaction failed: ${t.error?.message}` });
    }
    if (!trace && caps.values.forkEngine) {
      let fork;
      try {
        fork = await startFork({ forkUrl: net.evmRpc, at: { txHash: hash } });
        const r = await forkReplayTx(fork, tx, block);
        trace = { source: "fork", tree: r.tree, diff: r.diff, receipt: r.receipt };
      } catch (e) {
        findings.push({ level: "warn", text: `local fork replay failed: ${e.message}` });
      } finally {
        fork?.stop();
      }
    } else if (!trace) findings.push({ level: "info", text: "no call tree: the node serves no debug_traceTransaction and no local fork engine (anvil) is installed" });
  }

  let tree = null;
  let consistency = null;
  if (trace) {
    const pre = new Set((caps.values.activePrecompiles ?? []).map((a) => a.toLowerCase()));
    tree = normalizeFrame(abi, trace.tree, pre);
    if (trace.source === "node") {
      const nStatus = tree.error ? "reverted" : "success";
      consistency = nStatus === status ? { match: true, text: `node debug trace (${trace.url}); status matches the receipt` } : { match: false, text: `the node trace says ${nStatus}, the receipt says ${status}` };
      if (!revert && tree.error) revert = { ...(revertOrigin(tree)?.revert ?? decodeRevert(abi, "0x")), source: "node debug trace" };
    }
    if (trace.source === "fork") {
      const fStatus = trace.receipt?.status === "0x1" ? "success" : "reverted";
      const fCharged = chargedGas(BigInt(trace.receipt?.gasUsed ?? 0), gasLimit, caps.values.minGasMultiplier);
      const match = fStatus === status && fCharged === gasUsed;
      consistency = match
        ? { match: true, text: `the replay reproduced the receipt (status ${status}, ${gasUsed} gas charged)` }
        : { match: false, text: `the replay says ${fStatus} / ${fCharged} gas charged, the chain says ${status} / ${gasUsed}: treat the tree as approximate` };
      if (nativeCount > 0) findings.push({ level: "info", text: `${nativeCount} native-lane transaction(s) share this block; the replay applies only the EVM transactions before this one` });
      if (anyPrecompile(tree)) findings.push({ level: "warn", text: "the call reaches a QoreChain precompile; the local fork does not emulate precompiles, so frames below it are approximate" });
      if (!revert && tree.error) revert = { ...(revertOrigin(tree)?.revert ?? decodeRevert(abi, "0x")), source: "local replay" };
    }
  }
  if (caps.values.minGasMultiplier && Number(caps.values.minGasMultiplier) > 0 && tree?.gasUsed && BigInt(tree.gasUsed) < gasUsed) {
    findings.push({ level: "info", text: `execution used ${BigInt(tree.gasUsed)} gas but ${gasUsed} was charged: the chain charges at least ${Number(caps.values.minGasMultiplier) * 100}% of the ${gasLimit} gas limit` });
  }
  const origin = tree ? revertOrigin(tree) : null;
  return {
    kind: "evm-trace",
    network: net.name,
    hash,
    block: blockNumber,
    status,
    from: tx.from,
    to: tx.to,
    call: tx.to ? decodeCall(abi, tx.input) : { constructor: true },
    gas: { limit: gasLimit.toString(), charged: gasUsed.toString(), executed: tree?.gasUsed ? BigInt(tree.gasUsed).toString() : null, txCap: EVM_TX_GAS_CAP.toString(), percentOfTxCap: Number((gasUsed * 10_000n) / EVM_TX_GAS_CAP) / 100, effectiveGasPriceWei: price.toString(), feeWei: (gasUsed * price).toString() },
    revert,
    revertFrame: origin ? { path: origin.path, to: origin.to, function: origin.call?.function ?? origin.call?.selector ?? null } : null,
    events: receipt.logs.map((l) => decodeLog(abi, l)),
    blockTxs: { evm: evmCount, native: nativeCount },
    trace: tree ? { source: trace.source, url: trace.url ?? null, consistency, root: tree, events: collectLogs(tree), stateDiff: trace.diff } : null,
    findings,
  };
}
