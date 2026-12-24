// Simulate a native transaction on the node (REST /cosmos/tx/v1beta1/simulate)
// and run the local preflight the node's Simulate does not do.
import { TxRaw, TxBody, AuthInfo, Fee, SignerInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { Any } from "cosmjs-types/google/protobuf/any";
import { qorechainRegistry, fetchPqcStatus, resolveSignBytesVersion, exactHybridGas } from "@qorechain/sdk";
import { rest, politeFetch } from "../http.js";
import { decodeTx, parseTxBytes } from "./txdecode.js";
import { preflight, signerAddress } from "./preflight.js";
import { explainNativeError } from "./errors.js";

async function accountOf(net, address, f) {
  const r = await rest(net.rest, `/cosmos/auth/v1beta1/accounts/${address}`, f);
  if (r.status !== 200 || !r.json?.account) return null;
  const a = r.json.account.base_account ?? r.json.account;
  const pk = a.pub_key;
  let pubkey = null;
  if (pk?.key) pubkey = { typeUrl: pk["@type"], value: Uint8Array.from([0x0a, Buffer.from(pk.key, "base64").length, ...Buffer.from(pk.key, "base64")]) };
  return { address: a.address, accountNumber: BigInt(a.account_number ?? 0), sequence: BigInt(a.sequence ?? 0), pubkey };
}

/** Build unsigned tx bytes (empty signature) for `signer` and `messages`. */
export async function buildUnsigned(net, { signer, messages, memo = "", fee }, opts = {}) {
  if (!signer || !/^qor1/.test(signer)) throw new Error("give the signer's qor1 address");
  if (!Array.isArray(messages) || !messages.length) throw new Error("give at least one message as { typeUrl, value }");
  const registry = qorechainRegistry();
  const body = TxBody.encode(TxBody.fromPartial({ messages: messages.map((m) => registry.encodeAsAny(m)), memo })).finish();
  const acc = await accountOf(net, signer, opts);
  const authInfo = AuthInfo.encode(
    AuthInfo.fromPartial({
      signerInfos: [SignerInfo.fromPartial({ publicKey: acc?.pubkey ? Any.fromPartial(acc.pubkey) : undefined, modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } }, sequence: acc?.sequence ?? 0n })],
      fee: Fee.fromPartial({ amount: fee?.amount ?? [], gasLimit: BigInt(fee?.gas ?? 0) }),
    }),
  ).finish();
  return TxRaw.encode(TxRaw.fromPartial({ bodyBytes: body, authInfoBytes: authInfo, signatures: [new Uint8Array()] })).finish();
}

function parseEvents(events = []) {
  return events.map((e) => ({ type: e.type, attributes: Object.fromEntries((e.attributes ?? []).map((a) => [a.key, a.value])) }));
}

export async function simulateNative(net, input, opts = {}) {
  const f = { fetch: opts.fetch ?? politeFetch, timeoutMs: 60_000 };
  opts = { ...opts, fetch: f.fetch };
  const unsignedBuild = !input.txBytes;
  const bytes = input.txBytes ? parseTxBytes(input.txBytes) : await buildUnsigned(net, input, f);
  const tx = decodeTx(bytes);
  const si = tx.signerInfos[0];
  const signer = input.signer ?? (si ? signerAddress(si.pubkeyType, si.pubkey) : null) ?? firstSigner(tx);

  const [sim, account, pqc, params, fee, sbv] = await Promise.all([
    rest(net.rest, "/cosmos/tx/v1beta1/simulate", { ...f, body: { tx_bytes: Buffer.from(bytes).toString("base64") } }),
    signer ? accountOf(net, signer, f) : null,
    signer ? fetchPqcStatus({ rest: net.rest, address: signer, fetch: opts.fetch }).catch(() => null) : null,
    rest(net.rest, "/qorechain/pqc/v1/params", f).catch(() => ({})),
    rest(net.rest, "/cosmos/evm/feemarket/v1/params", f).catch(() => ({})),
    resolveSignBytesVersion({ chainId: net.chainId, rest: net.rest, signBytesVersion: "auto", fetch: opts.fetch }).catch(() => "v2"),
  ]);

  let simulation = null;
  let failure = null;
  if (sim.status === 200 && sim.json?.gas_info) {
    simulation = { gasUsed: Number(sim.json.gas_info.gas_used), events: parseEvents(sim.json.result?.events), msgResponses: (sim.json.result?.msg_responses ?? []).map((r) => r["@type"]) };
  } else {
    const d = sim.json?.details?.find((x) => x["@type"]?.endsWith("TxResponse"));
    failure = explainNativeError({ codespace: d?.codespace ?? "sdk", code: d?.code ?? sim.json?.code ?? 1, rawLog: d?.raw_log ?? sim.json?.message ?? sim.text });
    failure.gasUsed = d?.gas_used ? Number(d.gas_used) : null;
  }

  const minGasPrice = fee.json?.params?.min_gas_price ? Number(fee.json.params.min_gas_price) : null;
  const pf = preflight(tx, {
    chainId: net.chainId,
    signBytesVersion: sbv,
    account,
    pqc,
    minGasPrice,
    simulatedGas: simulation?.gasUsed ?? null,
    exactHybridGas,
    classicalFallback: params.json?.params?.allow_classical_fallback ?? false,
  });

  const recommended = simulation ? (() => {
    const gas = exactHybridGas(simulation.gasUsed);
    return { gasLimit: gas, feeUqor: minGasPrice ? Math.ceil(gas * minGasPrice) : null, rule: "ceil(simulated x 1.02) + 2000 (hybrid exact gas); fee = gas x minimum gas price" };
  })() : null;

  let status = failure ? "fails_in_simulation" : pf.wouldBeRefused ? "would_be_refused" : "ok";
  return {
    kind: "native-simulation",
    network: net.name,
    status,
    signer,
    built: unsignedBuild ? "unsigned tx built from the given messages (empty signature)" : "tx bytes as given",
    messages: tx.messages.map((m) => ({ typeUrl: m.typeUrl, value: m.value })),
    memo: tx.memo,
    hybridExtension: tx.hybrid ? { algorithmId: tx.hybrid.algorithmId, signatureBytes: tx.hybrid.signature.length, publicKeyBytes: tx.hybrid.publicKey.length } : null,
    fee: { amount: tx.fee.amount, gasLimit: tx.fee.gasLimit.toString() },
    pqc: pqc ? { registered: pqc.registered, proven: pqc.proven ?? null, signBytes: sbv } : null,
    simulation,
    failure,
    preflight: pf.checks,
    recommended,
    note: "the node's Simulate skips signature checks and the post-quantum admission rules; the preflight above covers them",
  };
}

function firstSigner(tx) {
  for (const m of tx.messages) {
    const v = m.value ?? {};
    for (const k of ["fromAddress", "sender", "delegatorAddress", "creator", "signer", "owner"]) if (typeof v[k] === "string" && v[k].startsWith("qor1")) return v[k];
  }
  return null;
}

/** Look up a mined native tx and explain it. */
export async function nativeTx(net, hash, opts = {}) {
  const h = hash.replace(/^0x/, "").toUpperCase();
  const r = await rest(net.rest, `/cosmos/tx/v1beta1/txs/${h}`, { fetch: opts.fetch });
  if (r.status !== 200 || !r.json?.tx_response) {
    return { kind: "native-tx", network: net.name, hash: h, found: false, note: "not in any block: the node refused it before inclusion (a CheckTx refusal is not stored on chain and costs no fee), it is still pending, or it was never sent", raw: r.json?.message ?? r.text };
  }
  const t = r.json.tx_response;
  return {
    kind: "native-tx",
    network: net.name,
    hash: h,
    found: true,
    height: Number(t.height),
    status: t.code === 0 ? "success" : "failed",
    gas: { wanted: Number(t.gas_wanted), used: Number(t.gas_used) },
    failure: t.code === 0 ? null : explainNativeError({ codespace: t.codespace, code: t.code, rawLog: t.raw_log, txHash: h }),
    messages: (r.json.tx?.body?.messages ?? []).map((m) => m["@type"]),
    events: parseEvents(t.events),
  };
}
