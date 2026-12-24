// Turn a native-lane failure (codespace + code + log) into a readable reason.
// The SDK's decoder gives the kind and the advice; the table generated from
// the chain's public source gives every registered description.
import { readFileSync } from "node:fs";
import { decodeTxError } from "@qorechain/sdk";

export const CHAIN_ERRORS = JSON.parse(readFileSync(new URL("./chain-errors.json", import.meta.url), "utf8"));

/** Extra plain-language hints for the refusals developers meet most. */
const HINTS = {
  "pqc/6": "the account has no post-quantum record on chain; register its ML-DSA-87 key first (MsgRegisterPQCKeyV2 with proof of possession)",
  "pqc/7": "this account already has a post-quantum key; rotate it (MsgRotatePQCKey) instead of registering again",
  "pqc/8": "the account has no registered post-quantum key and the chain accepts no classical-only signatures; the only classical message it takes is the key registration itself",
  "pqc/20": "the account has a registered post-quantum key, so every transaction must carry the hybrid (ML-DSA-87) signature extension",
  "pqc/21": "the ML-DSA-87 signature did not verify: wrong key (not the registered one), wrong sign-bytes form for this network, or the body/auth info changed after signing",
  "pqc/24": "the hybrid signature extension is malformed or there is more than one",
  "pqc/26": "EVM-lane transactions need a registered post-quantum key and an open EVM authorisation window (MsgOpenEVMWindow)",
  "pqc/27": "the EVM authorisation window has no transactions, blocks or value left; open a new one",
  "pqc/28": "the EVM authorisation window parameters are invalid",
  "pqc/231": "the proof of possession does not verify: sign it for this chain id and this account with the key being registered",
  "sdk/5": "the account cannot pay the amount plus the fee",
  "sdk/11": "the gas limit is below what the transaction uses; with a hybrid signature use ceil(simulated x 1.02) + 2000",
  "sdk/13": "the fee is below gas limit x minimum gas price",
  "sdk/32": "the signer's sequence is not the account's current sequence (another tx landed first, or the tx was built from stale data)",
};

export function registeredDescription(codespace, code) {
  return CHAIN_ERRORS[codespace]?.[String(code)] ?? null;
}

export function explainNativeError({ codespace, code, rawLog, txHash }) {
  const d = decodeTxError({ codespace, code: Number(code), rawLog, txHash });
  const cs = d.codespace || codespace || "sdk";
  return {
    codespace: cs,
    code: Number(d.code ?? code),
    kind: d.kind,
    title: registeredDescription(cs, d.code ?? code),
    reason: d.message,
    hint: HINTS[`${cs}/${d.code ?? code}`] ?? null,
    rawLog: rawLog ?? null,
  };
}
