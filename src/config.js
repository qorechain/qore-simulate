// Network endpoints and chain constants. Testnet (diana) is the default.
import { getNetwork } from "@qorechain/sdk";

/** EVM per-transaction gas cap from chain v3.3.0 (EIP-7825 value, 2^24). */
export const EVM_TX_GAS_CAP = 16_777_216n;

// Second public endpoint set of the same testnet chain. Reads can be spread
// over it; on 2026-12-22 only its REST edge served /cosmos/evm/vm/v1/trace_call.
const TESTNET_SET_2 = { rest: "https://api-testnet-2.qore.host", evmRpc: "https://evm-testnet-2.qore.host", rpc: "https://rpc-testnet-2.qore.host" };

export function resolveNetwork(opts = {}) {
  const name = opts.network ?? process.env.QORE_SIM_NETWORK ?? "testnet";
  if (name !== "testnet" && name !== "mainnet") throw new Error(`network must be testnet or mainnet, got "${name}"`);
  const n = getNetwork(name);
  const set1 = { rest: n.endpoints.rest, evmRpc: n.endpoints.evmRpc, rpc: n.endpoints.rpc };
  const set2 = name === "testnet" ? TESTNET_SET_2 : null;
  const useSet2 = String(opts.endpointSet ?? process.env.QORE_SIM_ENDPOINT_SET ?? "1") === "2" && set2;
  const base = useSet2 ? set2 : set1;
  return {
    name,
    chainId: n.chainId,
    evmChainId: name === "mainnet" ? 9801 : 9800,
    evmRpc: opts.evmRpc ?? process.env.QORE_SIM_EVM_RPC ?? base.evmRpc,
    rest: opts.rest ?? process.env.QORE_SIM_REST ?? base.rest,
    rpc: opts.rpc ?? process.env.QORE_SIM_RPC ?? base.rpc,
    alt: useSet2 ? set1 : set2,
  };
}
