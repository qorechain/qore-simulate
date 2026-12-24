// Normalise a callTracer frame tree (node or local fork) into a decoded tree.
import { decodeCall, decodeOutput, decodeRevert, decodeLog } from "./decode.js";

const big = (h) => (h === undefined || h === null ? null : BigInt(h));

export function normalizeFrame(abi, frame, precompiles = new Set(), depth = 0, path = "0") {
  const to = frame.to?.toLowerCase();
  const failed = !!frame.error;
  const node = {
    path,
    depth,
    type: frame.type,
    from: frame.from,
    to: frame.to,
    value: frame.value ? big(frame.value).toString() : "0",
    gas: frame.gas ? big(frame.gas).toString() : null,
    gasUsed: frame.gasUsed ? big(frame.gasUsed).toString() : null,
    input: frame.input,
    output: frame.output,
    call: frame.type === "CREATE" || frame.type === "CREATE2" ? { constructor: true } : decodeCall(abi, frame.input),
    returns: failed || frame.type?.startsWith("CREATE") ? null : decodeOutput(abi, frame.input, frame.output),
    error: frame.error ?? null,
    revert: failed ? decodeRevert(abi, frame.output ?? frame.revertReason ?? "0x") : null,
    precompile: !!to && precompiles.has(to),
    logs: (frame.logs ?? []).map((l) => ({ ...decodeLog(abi, l), position: l.position !== undefined ? Number(l.position) : undefined })),
    calls: [],
  };
  if (failed && frame.revertReason && node.revert.kind === "empty") node.revert = { kind: "reason", reason: frame.revertReason };
  if (failed && !/revert/i.test(frame.error) && node.revert.kind === "empty") node.revert = { kind: "vm_error", reason: frame.error };
  node.calls = (frame.calls ?? []).map((c, i) => normalizeFrame(abi, c, precompiles, depth + 1, `${path}.${i}`));
  return node;
}

/**
 * All logs in execution order, skipping frames that reverted (their logs
 * never land). callTracer gives each log a `position`: the number of child
 * calls made before it, which interleaves a frame's logs with its children.
 */
export function collectLogs(node, out = []) {
  if (node.error) return out;
  const own = node.logs.map((l) => ({ ...l, frame: node.path }));
  let next = 0;
  for (let i = 0; i <= node.calls.length; i++) {
    while (next < own.length && (own[next].position ?? node.calls.length) <= i) out.push(own[next++]);
    if (i < node.calls.length) collectLogs(node.calls[i], out);
  }
  return out;
}

export function anyPrecompile(node) {
  return node.precompile || node.calls.some(anyPrecompile);
}

/** The deepest failing frame: where the revert started. */
export function revertOrigin(node) {
  if (!node.error) return null;
  for (const c of node.calls) {
    const o = revertOrigin(c);
    if (o) return o;
  }
  return node;
}

/** Plain-text rendering for the CLI. */
export function renderTree(node, lines = [], prefix = "", last = true) {
  const head = node.depth === 0 ? "" : `${prefix}${last ? "└─ " : "├─ "}`;
  const fn = node.call?.function ? `${node.call.name}(${(node.call.args ?? []).map((a) => `${a.name}=${short(a.value)}`).join(", ")})` : node.call?.constructor === true ? "constructor" : node.call?.selector ? `selector ${node.call.selector}` : "(no calldata)";
  const value = node.value && node.value !== "0" ? ` value=${node.value}` : "";
  const status = node.error ? `  REVERT: ${node.revert?.reason ?? node.error}` : node.returns ? `  -> ${node.returns.map((r) => short(r.value)).join(", ")}` : "";
  const pc = node.precompile ? "  [precompile]" : "";
  lines.push(`${head}${node.type} ${node.to ?? "(new contract)"} ${fn}${value}  ${node.gasUsed ? `gas=${node.gasUsed}` : ""}${pc}${status}`);
  const childPrefix = node.depth === 0 ? "" : `${prefix}${last ? "   " : "│  "}`;
  for (const l of node.logs) lines.push(`${childPrefix}${node.calls.length ? "│" : " "}  event ${l.name ? `${l.name}(${(l.args ?? []).map((a) => `${a.name}=${short(a.value)}`).join(", ")})` : `topic0 ${l.topics?.[0]?.slice(0, 10)}...`}`);
  node.calls.forEach((c, i) => renderTree(c, lines, childPrefix, i === node.calls.length - 1));
  return lines;
}

function short(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 46 ? `${s.slice(0, 20)}...${s.slice(-8)}` : s;
}
