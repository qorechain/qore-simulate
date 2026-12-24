// Local fork engine: a short-lived anvil process forked from the node's state
// at a fixed height. It gives call trees, logs and state diffs that the public
// node does not serve. The node stays the authority for success, revert and
// return data; the fork's answer is cross-checked against it.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { jsonRpc } from "../http.js";
import { USER_AGENT } from "../http.js";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const live = new Set();
process.on("exit", () => {
  for (const c of live) c.kill("SIGKILL");
});

/**
 * Start a fork. `at` is { block: number } (state after that block) or
 * { txHash } (state of the tx's block just before that tx: anvil replays the
 * block's earlier EVM transactions).
 */
export async function startFork({ forkUrl, at, hardfork = "prague", timeoutMs = 45_000, bin = process.env.QORE_SIM_ANVIL ?? "anvil" }) {
  const port = await freePort();
  const args = ["--fork-url", forkUrl, "--fork-header", `User-Agent: ${USER_AGENT}`, "--hardfork", hardfork, "--host", "127.0.0.1", "--port", String(port), "--auto-impersonate", "--silent", "--no-storage-caching"];
  if (at?.block !== undefined) args.push("--fork-block-number", String(at.block));
  if (at?.txHash) args.push("--fork-transaction-hash", at.txHash);
  const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
  live.add(child);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()).length > 4000 && (stderr = stderr.slice(-4000)));
  const url = `http://127.0.0.1:${port}`;
  const stop = () => {
    live.delete(child);
    child.kill("SIGTERM");
  };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`fork engine exited: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
    try {
      await jsonRpc(url, "eth_chainId", [], { timeoutMs: 2000 });
      return { url, stop, args };
    } catch {
      if (Date.now() > deadline) {
        stop();
        throw new Error("fork engine did not start in time");
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

const TRACE_CFG = { tracer: "callTracer", tracerConfig: { withLog: true } };
const DIFF_CFG = { tracer: "prestateTracer", tracerConfig: { diffMode: true } };

export async function forkTraceCall(fork, args, overrides) {
  const extra = overrides && Object.keys(overrides).length ? { stateOverrides: overrides } : {};
  const [tree, diff] = await Promise.all([
    jsonRpc(fork.url, "debug_traceCall", [args, "latest", { ...TRACE_CFG, ...extra }], { timeoutMs: 120_000 }),
    jsonRpc(fork.url, "debug_traceCall", [args, "latest", { ...DIFF_CFG, ...extra }], { timeoutMs: 120_000 }).catch(() => null),
  ]);
  return { tree, diff };
}

/** Re-execute a mined tx on a fork positioned just before it, in a block like the original. */
export async function forkReplayTx(fork, tx, block) {
  await jsonRpc(fork.url, "evm_setNextBlockTimestamp", [Number(block.timestamp)]).catch(() => {});
  if (block.baseFeePerGas) await jsonRpc(fork.url, "anvil_setNextBlockBaseFeePerGas", [block.baseFeePerGas]).catch(() => {});
  if (block.miner) await jsonRpc(fork.url, "anvil_setCoinbase", [block.miner]).catch(() => {});
  const send = { from: tx.from, to: tx.to ?? undefined, data: tx.input, value: tx.value, gas: tx.gas, nonce: tx.nonce };
  if (tx.maxFeePerGas) Object.assign(send, { maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas });
  else send.gasPrice = tx.gasPrice;
  if (tx.accessList?.length) send.accessList = tx.accessList;
  const head = Number(await jsonRpc(fork.url, "eth_blockNumber", []));
  const sent = await jsonRpc(fork.url, "eth_sendTransaction", [send]);
  // anvil may hold the tx in its pool: mine it. It can also record the replay
  // under the original hash (impersonated, same fields), so look up both.
  let hash = sent;
  let receipt = await jsonRpc(fork.url, "eth_getTransactionReceipt", [sent]).catch(() => null);
  if (!receipt) {
    await jsonRpc(fork.url, "evm_mine", []);
    for (const h of [sent, tx.hash]) {
      const r = await jsonRpc(fork.url, "eth_getTransactionReceipt", [h]).catch(() => null);
      if (r && Number(r.blockNumber) > head) {
        hash = h;
        receipt = r;
        break;
      }
    }
  }
  if (!receipt) throw new Error("the fork did not include the replayed transaction");
  const [tree, diff] = await Promise.all([
    jsonRpc(fork.url, "debug_traceTransaction", [hash, TRACE_CFG], { timeoutMs: 120_000 }),
    jsonRpc(fork.url, "debug_traceTransaction", [hash, DIFF_CFG], { timeoutMs: 120_000 }).catch(() => null),
  ]);
  return { receipt, tree, diff };
}
