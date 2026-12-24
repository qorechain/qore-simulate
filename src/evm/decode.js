// ABI-aware decoding of calldata, return data, revert data and logs.
// No remote signature lookups: only the ABIs the user provides (privacy).
import { decodeFunctionData, decodeFunctionResult, decodeEventLog, decodeErrorResult, decodeAbiParameters, toFunctionSelector, toEventSelector } from "viem";

export const PANIC_CODES = {
  0x00: "generic compiler panic",
  0x01: "assert() failed",
  0x11: "arithmetic overflow or underflow",
  0x12: "division or modulo by zero",
  0x21: "invalid enum value",
  0x22: "corrupt storage byte array",
  0x31: "pop() on an empty array",
  0x32: "array index out of bounds",
  0x41: "out of memory (allocation too large)",
  0x51: "call to an uninitialised internal function",
};

/** Flatten ABI inputs: an array of ABI arrays, foundry/hardhat artifacts, or a JSON string. */
export function normalizeAbis(input) {
  if (!input) return [];
  const list = Array.isArray(input) && input.length && !Array.isArray(input[0]) && typeof input[0] === "object" && input[0].type ? [input] : Array.isArray(input) ? input : [input];
  const out = [];
  for (let item of list) {
    if (typeof item === "string") item = JSON.parse(item);
    if (item && !Array.isArray(item) && Array.isArray(item.abi)) item = item.abi;
    if (Array.isArray(item)) out.push(...item.filter((x) => x && typeof x === "object" && x.type));
  }
  return out;
}

const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));

function signature(item) {
  return `${item.name}(${(item.inputs ?? []).map((i) => formatType(i)).join(",")})`;
}
function formatType(p) {
  if (p.type.startsWith("tuple")) return `(${p.components.map(formatType).join(",")})${p.type.slice(5)}`;
  return p.type;
}
function named(params, values) {
  if (!params) return [];
  return params.map((p, i) => ({ name: p.name || `arg${i}`, type: formatType(p), value: jsonSafe(Array.isArray(values) ? values[i] : values) }));
}

/** Decode calldata against the ABIs. Returns null when nothing matches. */
export function decodeCall(abi, input) {
  if (!input || input === "0x" || input.length < 10) return null;
  const sel = input.slice(0, 10).toLowerCase();
  const fn = abi.find((x) => x.type === "function" && toFunctionSelector(x) === sel);
  if (!fn) return { selector: sel };
  try {
    const { args } = decodeFunctionData({ abi: [fn], data: input });
    return { selector: sel, function: signature(fn), name: fn.name, args: named(fn.inputs, args) };
  } catch (e) {
    return { selector: sel, function: signature(fn), name: fn.name, error: `calldata does not decode: ${e.shortMessage ?? e.message}` };
  }
}

export function decodeOutput(abi, input, output) {
  const sel = input?.slice(0, 10).toLowerCase();
  const fn = sel && abi.find((x) => x.type === "function" && toFunctionSelector(x) === sel);
  if (!fn || !output || output === "0x" || !fn.outputs?.length) return null;
  try {
    const v = decodeFunctionResult({ abi: [fn], functionName: fn.name, data: output });
    return named(fn.outputs, fn.outputs.length === 1 ? [v] : v);
  } catch {
    return null;
  }
}

/** Decode revert data: Error(string), Panic(uint256), or a custom error from the ABIs. */
export function decodeRevert(abi, data) {
  if (!data || data === "0x") return { kind: "empty", reason: "reverted without a reason (no revert data)" };
  const sel = data.slice(0, 10).toLowerCase();
  if (sel === "0x08c379a0") {
    try {
      const [msg] = decodeAbiParameters([{ type: "string" }], `0x${data.slice(10)}`);
      return { kind: "error_string", reason: msg, signature: "Error(string)" };
    } catch {
      /* fall through */
    }
  }
  if (sel === "0x4e487b71") {
    try {
      const [code] = decodeAbiParameters([{ type: "uint256" }], `0x${data.slice(10)}`);
      const n = Number(code);
      return { kind: "panic", code: n, reason: `panic 0x${n.toString(16).padStart(2, "0")}: ${PANIC_CODES[n] ?? "unknown panic code"}`, signature: "Panic(uint256)" };
    } catch {
      /* fall through */
    }
  }
  const err = abi.find((x) => x.type === "error" && toFunctionSelector({ ...x, type: "function" }) === sel);
  if (err) {
    try {
      const { args } = decodeErrorResult({ abi: [err], data });
      const a = named(err.inputs, args);
      return { kind: "custom_error", signature: signature(err), name: err.name, args: a, reason: `${err.name}(${a.map((x) => `${x.name}=${x.value}`).join(", ")})` };
    } catch {
      /* fall through */
    }
  }
  return { kind: "unknown", selector: sel, reason: `custom error ${sel} (not in the provided ABIs)`, data };
}

/** Decode one log against the ABIs. */
export function decodeLog(abi, log) {
  const topic0 = log.topics?.[0]?.toLowerCase();
  const ev = topic0 && abi.find((x) => x.type === "event" && !x.anonymous && toEventSelector(x) === topic0);
  const base = { address: log.address, topics: log.topics, data: log.data };
  if (!ev) return { ...base, event: null };
  try {
    const d = decodeEventLog({ abi: [ev], topics: log.topics, data: log.data });
    return { ...base, event: signature(ev), name: ev.name, args: named(ev.inputs, ev.inputs.map((i, k) => (Array.isArray(d.args) ? d.args[k] : d.args[i.name]))) };
  } catch (e) {
    return { ...base, event: signature(ev), name: ev.name, error: e.shortMessage ?? e.message };
  }
}
