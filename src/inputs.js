// Shared input handling for the CLI and the web UI.
import { readFileSync } from "node:fs";
import { encodeFunctionData } from "viem";
import { normalizeAbis } from "./evm/decode.js";

/** "@file" reads a file; JSON text is parsed; anything else is returned as is. */
export function readMaybeFile(v) {
  if (typeof v !== "string") return v;
  const text = v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v;
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t);
  return t;
}

function coerce(type, v) {
  if (/^u?int\d*$/.test(type)) return BigInt(v);
  if (type === "bool") return v === true || v === "true";
  if (type.endsWith("[]")) return (Array.isArray(v) ? v : JSON.parse(v)).map((x) => coerce(type.slice(0, -2), x));
  return v;
}

/** Encode calldata from an ABI function name and JSON args. */
export function encodeCall(abiInput, fn, args = []) {
  const abi = normalizeAbis(abiInput);
  const cands = abi.filter((x) => x.type === "function" && (x.name === fn || `${x.name}(${x.inputs.map((i) => i.type).join(",")})` === fn) && x.inputs.length === args.length);
  if (!cands.length) throw new Error(`no function "${fn}" with ${args.length} argument(s) in the ABI`);
  const f = cands[0];
  return encodeFunctionData({ abi: [f], functionName: f.name, args: f.inputs.map((inp, i) => coerce(inp.type, args[i])) });
}

export function loadAbis(list) {
  return (list ?? []).map((x) => readMaybeFile(x.startsWith("@") ? x : `@${x}`));
}
