#!/usr/bin/env node
// qore-sim: simulate and debug QoreChain transactions (EVM and native lanes).
import { parseArgs } from "../src/args.js";
import { resolveNetwork } from "../src/config.js";
import { capabilities } from "../src/capabilities.js";
import { simulateEvm } from "../src/evm/simulate.js";
import { traceEvmTx } from "../src/evm/trace-tx.js";
import { simulateNative, nativeTx } from "../src/native/simulate.js";
import { formatCaps, formatEvmSim, formatEvmTrace, formatNativeSim, formatNativeTx } from "../src/format.js";
import { readMaybeFile, encodeCall, loadAbis } from "../src/inputs.js";

const HELP = `qore-sim - transaction simulator and debugger for QoreChain

Usage:
  qore-sim caps                                   what the node serves (tracing, overrides, gas ceilings)
  qore-sim evm call --to 0x.. (--data 0x.. | --fn name --args '[..]') [--from 0x..] [--value wei]
                    [--gas n] [--block n] [--override @overrides.json] [--abi @Artifact.json ...]
                    [--trace auto|fork|node|none]
  qore-sim evm deploy --data 0x<initcode> [--from 0x..] [--abi ...]
  qore-sim evm tx <0xhash> [--abi @Artifact.json ...] [--trace auto|fork|node|none]
  qore-sim native simulate (--tx <base64|hex|@file> | --signer qor1.. --msgs @msgs.json [--gas n --fee uqor])
  qore-sim native tx <HASH>
  qore-sim ui [--port 8787]                       local web UI on 127.0.0.1

Options: --network testnet|mainnet (default testnet), --endpoint-set 1|2 (testnet), --evm-rpc URL, --rest URL, --rpc URL, --json
Call trees need the node's debug namespace or a local fork engine (anvil, from Foundry).`;

const a = parseArgs(process.argv.slice(2));
const net = resolveNetwork({ network: a.network, evmRpc: a.evmRpc, rest: a.rest, rpc: a.rpc, endpointSet: a.endpointSet });
const out = (obj, text) => console.log(a.json ? JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) : text(obj));

async function main() {
  const [cmd, sub, arg] = a._;
  if (!cmd || a.help || cmd === "help") return console.log(HELP);
  if (cmd === "caps") return out(await capabilities(net), formatCaps);
  if (cmd === "evm" && (sub === "call" || sub === "deploy")) {
    const abi = loadAbis(a.abi);
    let data = a.data;
    if (a.fn) data = encodeCall(abi, a.fn, a.args ? readMaybeFile(a.args) : []);
    const input = { from: a.from, to: sub === "deploy" ? undefined : a.to, data, value: a.value, gas: a.gas, block: a.block, overrides: a.override ? readMaybeFile(a.override) : undefined, abi, trace: a.trace };
    if (sub === "call" && !input.to) throw new Error("--to is required (use `evm deploy` for contract creation)");
    return out(await simulateEvm(net, input), formatEvmSim);
  }
  if (cmd === "evm" && sub === "tx") {
    if (!arg) throw new Error("give the tx hash");
    return out(await traceEvmTx(net, arg, { abi: loadAbis(a.abi), trace: a.trace }), formatEvmTrace);
  }
  if (cmd === "native" && sub === "simulate") {
    const input = a.tx ? { txBytes: readMaybeFile(a.tx) } : { signer: a.signer, messages: readMaybeFile(a.msgs), memo: a.memo, fee: a.gas ? { gas: a.gas, amount: a.fee ? [{ denom: "uqor", amount: String(a.fee) }] : [] } : undefined };
    const r = await simulateNative(net, input);
    out(r, formatNativeSim);
    process.exitCode = r.status === "ok" ? 0 : 2;
    return;
  }
  if (cmd === "native" && sub === "tx") {
    if (!arg) throw new Error("give the tx hash");
    return out(await nativeTx(net, arg), formatNativeTx);
  }
  if (cmd === "ui") {
    const { startUi } = await import("../web/server.js");
    return startUi(net, { port: Number(a.port ?? 8787) });
  }
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(`error: ${e.message}`);
  process.exitCode = 1;
});
