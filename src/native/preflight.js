// Local checks the node's Simulate does not do. On QoreChain, Simulate skips
// signature verification and the post-quantum admission rules (measured on
// diana: a classical-only tx, a tx without the hybrid extension and a tx with
// a wrong ML-DSA key all simulate fine and are then refused at broadcast with
// pqc 8, 20 and 21). These checks predict those refusals before sending.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { sha256 } from "@noble/hashes/sha256";
import { ripemd160 } from "@noble/hashes/ripemd160";
import { PubKey } from "cosmjs-types/cosmos/crypto/secp256k1/keys";
import { SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { addressesFrom20, hybridSignBytes, pqcVerify, pqcStatusPublicKey, ETHSECP256K1_PUBKEY_TYPE } from "@qorechain/sdk";
import { explainNativeError } from "./errors.js";

export const REGISTRATION_TYPES = new Set(["/qorechain.pqc.v1.MsgRegisterPQCKey", "/qorechain.pqc.v1.MsgRegisterPQCKeyV2"]);
const SECP_TYPE = "/cosmos.crypto.secp256k1.PubKey";

/** The signer's qor1 address from its public key Any. */
export function signerAddress(pubkeyType, pubkeyValue) {
  if (!pubkeyValue) return null;
  const key = PubKey.decode(pubkeyValue).key;
  let a20;
  if (pubkeyType === ETHSECP256K1_PUBKEY_TYPE) {
    const un = secp256k1.ProjectivePoint.fromHex(key).toRawBytes(false);
    a20 = keccak_256(un.subarray(1)).subarray(12);
  } else if (pubkeyType === SECP_TYPE) a20 = ripemd160(sha256(key));
  else return null;
  return addressesFrom20(a20).cosmos;
}

/** Verify the classical signature over SIGN_MODE_DIRECT sign bytes. */
export function verifyClassical({ pubkeyType, pubkey, signature, bodyBytes, authInfoBytes, chainId, accountNumber }) {
  const key = PubKey.decode(pubkey).key;
  const doc = SignDoc.encode(SignDoc.fromPartial({ bodyBytes, authInfoBytes, chainId, accountNumber: BigInt(accountNumber) })).finish();
  const hash = pubkeyType === ETHSECP256K1_PUBKEY_TYPE ? keccak_256(doc) : sha256(doc);
  if (signature.length !== 64) return false;
  try {
    return secp256k1.verify(signature, hash, key, { lowS: true, prehash: false });
  } catch {
    return false;
  }
}

const check = (id, ok, text, predicted) => ({ id, ok, text, ...(predicted ? { predicted } : {}) });

/**
 * ctx: { chainId, signBytesVersion, account: {accountNumber, sequence, pubkey?} | null,
 *        pqc: PqcStatus, minGasPrice (uqor per gas, number), simulatedGas (number|null),
 *        exactHybridGas(fn), classicalFallback (bool) }
 */
export function preflight(tx, ctx) {
  const checks = [];
  const si = tx.signerInfos[0];
  const onlyRegistration = tx.messages.length > 0 && tx.messages.every((m) => REGISTRATION_TYPES.has(m.typeUrl));

  if (tx.signerInfos.length !== 1) checks.push(check("signers", null, `${tx.signerInfos.length} signers: the checks below look at the first one only`));
  if (!ctx.account) checks.push(check("account", false, "the signer account does not exist on chain yet (it has never received funds)", explainNativeError({ codespace: "sdk", code: 9, rawLog: "account not found" })));

  // Sequence.
  if (ctx.account && si && BigInt(si.sequence) !== BigInt(ctx.account.sequence)) {
    checks.push(check("sequence", false, `signed with sequence ${si.sequence}, the account is at ${ctx.account.sequence}`, explainNativeError({ codespace: "sdk", code: 32, rawLog: "incorrect account sequence" })));
  } else if (ctx.account && si) checks.push(check("sequence", true, `sequence ${si.sequence} matches the account`));

  // Post-quantum admission.
  const registered = !!ctx.pqc?.registered;
  if (tx.hybridCount > 1) checks.push(check("pqc", false, `${tx.hybridCount} hybrid signature extensions: a transaction carries at most one`, explainNativeError({ codespace: "pqc", code: 24, rawLog: "a transaction carries at most one" })));
  if (onlyRegistration) {
    if (registered) checks.push(check("pqc", false, "registers a post-quantum key, but the account already has one", explainNativeError({ codespace: "pqc", code: 7, rawLog: "PQC account already registered" })));
    else checks.push(check("pqc", true, "key registration: the one message the chain accepts signed classically"));
  } else if (!tx.hybrid && !(tx.signatures[0]?.length)) {
    checks.push(check("pqc", null, registered
      ? "unsigned: sign it hybrid (secp256k1 + the registered ML-DSA-87 key); a classical-only signature is refused with pqc 20"
      : `unsigned, and the account has no registered post-quantum key: register one first (classical fallback ${ctx.classicalFallback ? "allowed" : "disabled"}, so anything else is refused with pqc 8)`));
  } else if (!registered && !tx.hybrid) {
    checks.push(check("pqc", false, `the account has no registered post-quantum key and the tx carries no hybrid signature (classical fallback ${ctx.classicalFallback ? "allowed" : "disabled"} on this chain)`, ctx.classicalFallback ? null : explainNativeError({ codespace: "pqc", code: 8, rawLog: "classical fallback not allowed" })));
  } else if (!registered && tx.hybrid) {
    checks.push(check("pqc", false, "the tx carries a hybrid signature but the account has no registered post-quantum key (the chain never registers a key from a transaction's extension)", explainNativeError({ codespace: "pqc", code: 8, rawLog: "classical fallback not allowed" })));
  } else if (registered && !tx.hybrid) {
    checks.push(check("pqc", false, "the account has a registered post-quantum key but the tx carries no hybrid signature extension", explainNativeError({ codespace: "pqc", code: 20, rawLog: "hybrid PQC signature required" })));
  } else {
    const regKey = pqcStatusPublicKey(ctx.pqc);
    if (!tx.hybrid.signature.length) checks.push(check("pqc", false, "the hybrid extension has an empty signature", explainNativeError({ codespace: "pqc", code: 21, rawLog: "hybrid PQC signature verification failed" })));
    else if (!regKey) checks.push(check("pqc", null, "the node did not return the registered key, so the ML-DSA-87 signature was not verified locally"));
    else {
      const msg = hybridSignBytes(ctx.signBytesVersion, ctx.chainId, tx.b0, tx.raw.authInfoBytes);
      const ok = pqcVerify(regKey, msg, tx.hybrid.signature);
      checks.push(ok
        ? check("pqc", true, `ML-DSA-87 signature verifies against the registered key (sign-bytes ${ctx.signBytesVersion})`)
        : check("pqc", false, `ML-DSA-87 signature does not verify against the registered key (sign-bytes ${ctx.signBytesVersion})`, explainNativeError({ codespace: "pqc", code: 21, rawLog: "hybrid PQC signature verification failed" })));
    }
  }

  // Classical signature.
  const sig = tx.signatures[0];
  const pub = si?.pubkey ?? ctx.account?.pubkey?.value ?? null;
  const pubType = si?.pubkeyType ?? ctx.account?.pubkey?.typeUrl ?? null;
  if (!sig || sig.length === 0) checks.push(check("signature", null, "unsigned: the classical signature is checked only at broadcast"));
  else if (!pub) checks.push(check("signature", null, "no public key in the tx or on chain: classical signature not checked"));
  else if (ctx.account) {
    const ok = verifyClassical({ pubkeyType: pubType, pubkey: pub, signature: sig, bodyBytes: tx.raw.bodyBytes, authInfoBytes: tx.raw.authInfoBytes, chainId: ctx.chainId, accountNumber: ctx.account.accountNumber });
    checks.push(ok ? check("signature", true, "classical signature verifies") : check("signature", false, "classical signature does not verify (wrong key, chain id or account number, or bytes changed after signing)", explainNativeError({ codespace: "sdk", code: 4, rawLog: "signature verification failed; please verify account number and chain-id: unauthorized" })));
  }

  // Fee and gas limit (Simulate checks neither).
  const gasLimit = BigInt(tx.fee.gasLimit ?? 0n);
  const paid = tx.fee.amount.filter((c) => c.denom === "uqor").reduce((s, c) => s + BigInt(c.amount), 0n);
  if (gasLimit > 0n && ctx.minGasPrice) {
    const need = BigInt(Math.ceil(Number(gasLimit) * ctx.minGasPrice));
    checks.push(paid >= need ? check("fee", true, `fee ${paid} uqor covers ${gasLimit} gas at ${ctx.minGasPrice} uqor/gas`) : check("fee", false, `fee ${paid} uqor is below ${need} uqor (${gasLimit} gas x ${ctx.minGasPrice} uqor/gas)`, explainNativeError({ codespace: "sdk", code: 13, rawLog: "insufficient fee" })));
  }
  if (gasLimit > 0n && ctx.simulatedGas) {
    const need = BigInt(ctx.exactHybridGas(ctx.simulatedGas));
    checks.push(gasLimit >= need ? check("gas_limit", true, `gas limit ${gasLimit} covers the simulated ${ctx.simulatedGas} (+ hybrid headroom ${need})`) : check("gas_limit", false, `gas limit ${gasLimit} is below ${need} (simulated ${ctx.simulatedGas}, ceil(x1.02)+2000): it would run out of gas in the block and still pay the fee`, explainNativeError({ codespace: "sdk", code: 11, rawLog: "out of gas" })));
  }
  return { checks, wouldBeRefused: checks.some((c) => c.ok === false) };
}
