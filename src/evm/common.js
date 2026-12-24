import { classifyEvmWindowRejection } from "@qorechain/evm";
import { decodeRevert } from "./decode.js";

export const hex = (n) => `0x${BigInt(n).toString(16)}`;

/** Parse a user value: decimal string, 0x hex, bigint or number. */
export function toBig(v, name = "value") {
  if (v === undefined || v === null || v === "") return undefined;
  try {
    return BigInt(v);
  } catch {
    throw new Error(`${name} must be an integer (decimal or 0x hex), got "${v}"`);
  }
}

/** Classify a node eth_call answer. */
export function classifyCall(abi, r, ctx = {}) {
  if (r.result !== undefined) return { status: "success", returnData: r.result };
  const msg = r.error?.message ?? "";
  if (r.error?.code === 3 || /execution reverted/i.test(msg)) {
    const data = typeof r.error?.data === "string" ? r.error.data : "0x";
    return { status: "reverted", revertData: data, revert: decodeRevert(abi, data), message: msg };
  }
  if (/out of gas|gas required exceeds allowance/i.test(msg)) {
    const nodeCapped = ctx.nodeCap && ctx.requested && BigInt(ctx.requested) > BigInt(ctx.nodeCap);
    return { status: "out_of_gas", message: msg, nodeCapped: !!nodeCapped };
  }
  const win = classifyEvmWindowRejection(msg);
  if (win) return { status: "refused", message: msg, admission: win };
  return { status: "error", message: msg };
}

/** Gas the chain charges for a gas limit: max(used, limit x min_gas_multiplier). */
export function chargedGas(used, limit, minGasMultiplier) {
  const m = Number(minGasMultiplier ?? 0);
  if (!limit) return BigInt(used);
  const floor = BigInt(Math.ceil(Number(limit) * m));
  return BigInt(used) > floor ? BigInt(used) : floor;
}
