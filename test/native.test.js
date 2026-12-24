import { test } from "node:test";
import assert from "node:assert/strict";
import * as sdk from "@qorechain/sdk";
import { decodeTx, decodeHybridExtension, parseTxBytes } from "../src/native/txdecode.js";
import { preflight, signerAddress } from "../src/native/preflight.js";
import { explainNativeError, CHAIN_ERRORS } from "../src/native/errors.js";

// Public BIP-39 test vector: never funded, offline only.
const MNEMONIC = "test test test test test test test test test test test junk";
const CHAIN = "qorechain-diana";
const acc = await sdk.deriveUnifiedAccount(MNEMONIC, 0);
const params = (over = {}) => ({
  chainId: CHAIN, accountNumber: 7n, sequence: 3n,
  fee: { amount: [{ denom: "uqor", amount: "30000" }], gas: "300000" },
  messages: [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: acc.cosmos, toAddress: acc.cosmos, amount: [{ denom: "uqor", amount: "1" }] } }],
  signBytesVersion: "v2",
  ...over,
});
const hybrid = (p = params(), a = acc) => new sdk.EthNativeSigner(a, { signBytesVersion: "v2" }).sign(p).txRawBytes;
const classical = (p = params()) => new sdk.EthNativeSigner(acc, { signMode: "classical" }).sign(p).txRawBytes;
const ctx = (over = {}) => ({
  chainId: CHAIN, signBytesVersion: "v2",
  account: { accountNumber: 7n, sequence: 3n, pubkey: null },
  pqc: { registered: true, pubkey: Buffer.from(acc.pqc.publicKey).toString("base64") },
  minGasPrice: 0.1, simulatedGas: 186_855, exactHybridGas: sdk.exactHybridGas, classicalFallback: false,
  ...over,
});
const failed = (r) => r.checks.filter((c) => c.ok === false).map((c) => `${c.id}:${c.predicted?.codespace}/${c.predicted?.code}`);

test("decodeTx finds the hybrid extension and the signer", () => {
  const t = decodeTx(hybrid());
  assert.equal(t.hybridCount, 1);
  assert.equal(t.hybrid.signature.length, sdk.ML_DSA_87_SIGNATURE_LENGTH);
  assert.equal(t.messages[0].typeUrl, "/cosmos.bank.v1beta1.MsgSend");
  assert.equal(signerAddress(t.signerInfos[0].pubkeyType, t.signerInfos[0].pubkey), acc.cosmos);
  assert.equal(decodeTx(classical()).hybrid, null);
});

test("hybrid extension proto decode matches the SDK encoder", () => {
  const sig = new Uint8Array(sdk.ML_DSA_87_SIGNATURE_LENGTH).fill(7);
  const any = sdk.encodeHybridExtension({ algorithm_id: 1, pqc_signature: sig });
  const d = decodeHybridExtension(any.value);
  assert.equal(d.algorithmId, 1);
  assert.deepEqual(d.signature, sig);
});

test("parseTxBytes accepts base64 and hex", () => {
  const b = hybrid();
  assert.deepEqual(parseTxBytes(Buffer.from(b).toString("base64")), b);
  assert.deepEqual(parseTxBytes(`0x${Buffer.from(b).toString("hex")}`), b);
});

test("a correct hybrid tx passes every check", () => {
  const r = preflight(decodeTx(hybrid()), ctx());
  assert.deepEqual(failed(r), []);
  assert.equal(r.wouldBeRefused, false);
  assert.ok(r.checks.find((c) => c.id === "pqc").text.includes("verifies"));
  assert.ok(r.checks.find((c) => c.id === "signature").ok);
});

// The three refusals seen live on diana (CheckTx) after Simulate said OK.
test("classical-only from a registered account: pqc 20", () => {
  assert.deepEqual(failed(preflight(decodeTx(classical()), ctx())), ["pqc:pqc/20"]);
});
test("classical-only from an unregistered account: pqc 8", () => {
  assert.deepEqual(failed(preflight(decodeTx(classical()), ctx({ pqc: { registered: false } }))), ["pqc:pqc/8"]);
});
test("hybrid signed with a key that is not the registered one: pqc 21", () => {
  const other = { ...acc, pqc: sdk.generatePqcKeypair() };
  assert.deepEqual(failed(preflight(decodeTx(hybrid(params(), other)), ctx())), ["pqc:pqc/21"]);
});
test("wrong sign-bytes form is caught as pqc 21", () => {
  const v1 = new sdk.EthNativeSigner(acc, { signBytesVersion: "v1" }).sign(params({ signBytesVersion: "v1" })).txRawBytes;
  assert.deepEqual(failed(preflight(decodeTx(v1), ctx())), ["pqc:pqc/21"]);
});

test("registration when already registered: pqc 7; first registration passes", () => {
  const pop = sdk.signProofOfPossession({ chainId: CHAIN, account: acc.cosmos, keypair: acc.pqc });
  const msg = sdk.buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop, chainId: CHAIN });
  const t = decodeTx(classical(params({ messages: [msg] })));
  assert.deepEqual(failed(preflight(t, ctx())), ["pqc:pqc/7"]);
  assert.deepEqual(failed(preflight(t, ctx({ pqc: { registered: false } }))), []);
});

test("fee, gas limit, sequence and classical signature checks", () => {
  assert.deepEqual(failed(preflight(decodeTx(hybrid(params({ fee: { amount: [{ denom: "uqor", amount: "100" }], gas: "300000" } }))), ctx())), ["fee:sdk/13"]);
  assert.deepEqual(failed(preflight(decodeTx(hybrid(params({ fee: { amount: [{ denom: "uqor", amount: "20000" }], gas: "150000" } }))), ctx())), ["gas_limit:sdk/11"]);
  assert.deepEqual(failed(preflight(decodeTx(hybrid()), ctx({ account: { accountNumber: 7n, sequence: 4n } }))), ["sequence:sdk/32"]);
  // Signed for account number 7, checked as 8: the classical signature cannot verify.
  assert.deepEqual(failed(preflight(decodeTx(hybrid()), ctx({ account: { accountNumber: 8n, sequence: 3n } }))), ["signature:sdk/4"]);
});

test("unsigned txs are not failed for missing signatures", () => {
  const t = decodeTx(classical());
  t.signatures = [new Uint8Array()];
  const r = preflight(t, ctx());
  assert.deepEqual(failed(r), []);
  assert.equal(r.checks.find((c) => c.id === "pqc").ok, null);
});

test("error explanations come from the SDK and the chain's registry", () => {
  const e = explainNativeError({ codespace: "pqc", code: 8, rawLog: "account has no PQC key and classical fallback is disabled: classical fallback not allowed" });
  assert.equal(e.title, "classical fallback not allowed");
  assert.equal(e.kind, "pqc_key_required");
  assert.match(e.hint, /register/);
  assert.equal(explainNativeError({ codespace: "pqc", code: 21, rawLog: "x" }).title, "hybrid PQC signature verification failed");
  const seq = explainNativeError({ codespace: "sdk", code: 32, rawLog: "incorrect account sequence" });
  assert.equal(seq.title, "incorrect account sequence");
  assert.match(seq.hint, /sequence/);
  for (const cs of ["pqc", "sdk", "evm", "abstractaccount", "amm"]) assert.ok(Object.keys(CHAIN_ERRORS[cs] ?? {}).length > 0, cs);
});
