// Plain-text rendering of results for the CLI.
import { renderTree } from "./evm/calltree.js";

const fmtGas = (g) => (g === null || g === undefined ? "?" : Number(g).toLocaleString("en-US"));
const weiToQor = (w) => {
  const s = BigInt(w).toString().padStart(19, "0");
  return `${s.slice(0, -18)}.${s.slice(-18).replace(/0+$/, "") || "0"}`;
};

function findings(lines, list) {
  for (const f of list ?? []) lines.push(`  [${f.level}] ${f.text}`);
}

export function formatCaps(c) {
  const lines = [`Node capabilities (${c.network}: ${c.evmRpc}, ${c.rest}) at ${c.probedAt}`, ""];
  for (const i of c.items) lines.push(`  ${i.supported ? "yes" : " no"}  ${i.label}\n       ${i.detail ?? ""}${i.ask ? `\n       to enable: ${i.ask}` : ""}`);
  lines.push("", `  head ${c.values.head}, state kept from ${c.values.lowestHeight}, eth_call gas ceiling ${c.values.ethCallGasCap}, min_gas_multiplier ${c.values.minGasMultiplier}, hybrid signatures ${c.values.pqcHybridMode}`);
  return lines.join("\n");
}

export function formatEvmSim(r) {
  const L = [`EVM simulation on ${r.network} at block ${r.block}: ${r.status.toUpperCase()}`];
  if (r.node.status === "success") L.push(`  return data: ${r.node.returnData}`);
  if (r.revert) L.push(`  revert: ${r.revert.reason}${r.revertFrame ? `  (raised in ${r.revertFrame.function ?? "?"} at ${r.revertFrame.to}, frame ${r.revertFrame.path})` : ""}`);
  if (r.node.status === "out_of_gas" || r.node.status === "error" || r.node.status === "refused") L.push(`  node: ${r.node.message}`);
  const g = r.gas;
  L.push(`  gas: ${g.used ? `used ${fmtGas(g.used)}${g.method ? ` (${g.method})` : ""}; ` : ""}per-tx cap ${fmtGas(g.txCap)}${g.percentOfTxCap !== undefined ? ` (${g.percentOfTxCap}% of cap)` : ""}; node eth_call ceiling ${fmtGas(g.nodeCallCap)}`);
  if (g.usedUntilRevert) L.push(`  gas used until the revert: ${fmtGas(g.usedUntilRevert)} (a mined revert is still charged at least min_gas_multiplier x the gas limit)`);
  if (g.recommendedLimit) L.push(`  suggested gas limit ${fmtGas(g.recommendedLimit)} (charged ${fmtGas(g.chargedAtRecommended)} at that limit)${g.chargedAtRequested ? `; at your limit: charged ${fmtGas(g.chargedAtRequested)}` : ""}`);
  if (r.trace) {
    L.push("", `Call tree (${r.trace.source === "fork" ? "local fork of the node's state" : r.trace.source === "node-rest" ? "node REST trace_call" : `node debug_traceCall${r.trace.eventsSource === "fork" ? "; events from the local fork" : ""}`}${r.trace.consistency ? `; ${r.trace.consistency.text}` : ""}):`);
    L.push(...renderTree(r.trace.root).map((x) => `  ${x}`));
    L.push("", `Events (${r.trace.events.length}):`);
    for (const e of r.trace.events) L.push(`  ${e.address} ${e.name ? `${e.name}(${e.args.map((a) => `${a.name}=${a.value}`).join(", ")})` : `topic0 ${e.topics[0]}`}`);
    stateChanges(L, r.trace.stateDiff);
  }
  if (r.findings.length) L.push("", "Notes:");
  findings(L, r.findings);
  return L.join("\n");
}

function stateChanges(L, diff) {
  if (!diff?.post) return;
  L.push("", "State changes:");
  for (const [addr, post] of Object.entries(diff.post)) {
    const pre = diff.pre?.[addr] ?? {};
    for (const [slot, v] of Object.entries(post.storage ?? {})) L.push(`  ${addr} slot ${slot.slice(0, 10)}...: ${pre.storage?.[slot] ?? "0x0"} -> ${v}`);
    if (post.balance && pre.balance !== post.balance) L.push(`  ${addr} balance: ${pre.balance ?? "0x0"} -> ${post.balance}`);
    if (post.nonce !== undefined && pre.nonce !== post.nonce && !/^0x0{40}$/.test(addr)) L.push(`  ${addr} nonce: ${pre.nonce ?? 0} -> ${post.nonce}`);
  }
}

export function formatEvmTrace(r) {
  const L = [`EVM transaction ${r.hash} on ${r.network}, block ${r.block}: ${r.status.toUpperCase()}`];
  L.push(`  ${r.from} -> ${r.to ?? "(contract creation)"} ${r.call?.function ? `${r.call.name}(${r.call.args.map((a) => `${a.name}=${a.value}`).join(", ")})` : r.call?.constructor === true ? "constructor" : r.call?.selector ?? ""}`);
  L.push(`  gas: limit ${fmtGas(r.gas.limit)}, charged ${fmtGas(r.gas.charged)}${r.gas.executed ? `, executed ${fmtGas(r.gas.executed)}` : ""}; ${r.gas.percentOfTxCap}% of the ${fmtGas(r.gas.txCap)} per-tx cap; fee ${weiToQor(r.gas.feeWei)} QOR`);
  if (r.revert) L.push(`  revert: ${r.revert.reason} (${r.revert.source})${r.revertFrame ? `, raised in ${r.revertFrame.function ?? "?"} at ${r.revertFrame.to}` : ""}`);
  L.push("", `Events from the receipt (${r.events.length}):`);
  for (const e of r.events) L.push(`  ${e.address} ${e.name ? `${e.name}(${e.args.map((a) => `${a.name}=${a.value}`).join(", ")})` : `topic0 ${e.topics[0]}`}`);
  if (r.trace) {
    L.push("", `Call tree (${r.trace.source === "fork" ? "local replay of the block up to this tx" : "node debug_traceTransaction"}${r.trace.consistency ? `; ${r.trace.consistency.text}` : ""}):`);
    L.push(...renderTree(r.trace.root).map((x) => `  ${x}`));
    stateChanges(L, r.trace.stateDiff);
  }
  if (r.findings.length) L.push("", "Notes:");
  findings(L, r.findings);
  return L.join("\n");
}

export function formatNativeSim(r) {
  const L = [`Native simulation on ${r.network}: ${r.status.toUpperCase().replace(/_/g, " ")}`, `  signer ${r.signer ?? "?"}; ${r.built}`];
  L.push(`  messages: ${r.messages.map((m) => m.typeUrl).join(", ")}`);
  L.push(`  hybrid signature extension: ${r.hybridExtension ? `yes (${r.hybridExtension.signatureBytes}-byte ML-DSA-87 signature)` : "no"}; post-quantum key registered: ${r.pqc ? r.pqc.registered : "?"}`);
  if (r.simulation) {
    L.push(`  gas used in simulation: ${fmtGas(r.simulation.gasUsed)}`);
    if (r.recommended) L.push(`  suggested gas limit ${fmtGas(r.recommended.gasLimit)}, fee ${r.recommended.feeUqor ?? "?"} uqor (${r.recommended.rule})`);
    L.push(`  events: ${r.simulation.events.map((e) => e.type).join(", ")}`);
  }
  if (r.failure) {
    L.push("", `Failure: ${r.failure.codespace} code ${r.failure.code}${r.failure.title ? ` (${r.failure.title})` : ""}`, `  ${r.failure.reason}`);
    if (r.failure.hint) L.push(`  hint: ${r.failure.hint}`);
  }
  L.push("", "Preflight (checks the node's Simulate does not run):");
  for (const c of r.preflight) {
    L.push(`  ${c.ok === true ? "ok  " : c.ok === false ? "FAIL" : " -  "} ${c.id}: ${c.text}`);
    if (c.predicted) L.push(`       broadcast would be refused: ${c.predicted.codespace} code ${c.predicted.code}${c.predicted.title ? ` (${c.predicted.title})` : ""}${c.predicted.hint ? `; ${c.predicted.hint}` : ""}`);
  }
  return L.join("\n");
}

export function formatNativeTx(r) {
  if (!r.found) return `Native tx ${r.hash} on ${r.network}: NOT FOUND\n  ${r.note}`;
  const L = [`Native tx ${r.hash} on ${r.network}, height ${r.height}: ${r.status.toUpperCase()}`, `  messages: ${r.messages.join(", ")}`, `  gas: wanted ${fmtGas(r.gas.wanted)}, used ${fmtGas(r.gas.used)} (${Math.round((r.gas.used / r.gas.wanted) * 100)}% of the limit; the fee was set by the limit, not by the use)`];
  if (r.failure) {
    L.push(`  failure: ${r.failure.codespace} code ${r.failure.code}${r.failure.title ? ` (${r.failure.title})` : ""}`, `  ${r.failure.reason}`);
    if (r.failure.hint) L.push(`  hint: ${r.failure.hint}`);
  }
  L.push(`  events: ${r.events.map((e) => e.type).join(", ")}`);
  return L.join("\n");
}
