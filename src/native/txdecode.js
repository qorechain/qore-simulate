// Decode TxRaw bytes into what the preflight needs: messages, the hybrid
// extension, signer infos, fee and the body without the extension (B0).
import { TxRaw, TxBody, AuthInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { qorechainRegistry, HYBRID_SIG_TYPE_URL } from "@qorechain/sdk";

let registry;
const reg = () => (registry ??= qorechainRegistry());

/** Accept base64 or hex (optionally 0x) tx bytes. */
export function parseTxBytes(s) {
  if (s instanceof Uint8Array) return s;
  const t = String(s).trim();
  if (/^(0x)?[0-9a-fA-F]+$/.test(t) && t.replace(/^0x/, "").length % 2 === 0) return Uint8Array.from(Buffer.from(t.replace(/^0x/, ""), "hex"));
  return Uint8Array.from(Buffer.from(t, "base64"));
}

function readVarint(buf, pos) {
  let x = 0n;
  let shift = 0n;
  for (;;) {
    const b = buf[pos++];
    if (b === undefined) throw new Error("truncated varint");
    x |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [x, pos];
    shift += 7n;
  }
}

/** PQCHybridSignature { algorithm_id = 1 (varint); pqc_signature = 2; pqc_public_key = 3 }. */
export function decodeHybridExtension(value) {
  const out = { algorithmId: null, signature: new Uint8Array(), publicKey: new Uint8Array() };
  let p = 0;
  while (p < value.length) {
    let key;
    [key, p] = readVarint(value, p);
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      let v;
      [v, p] = readVarint(value, p);
      if (field === 1) out.algorithmId = Number(v);
    } else if (wire === 2) {
      let len;
      [len, p] = readVarint(value, p);
      const bytes = value.subarray(p, p + Number(len));
      p += Number(len);
      if (field === 2) out.signature = bytes;
      if (field === 3) out.publicKey = bytes;
    } else throw new Error(`unexpected wire type ${wire} in the hybrid extension`);
  }
  return out;
}

export function decodeTx(bytes) {
  const raw = TxRaw.decode(bytes);
  const body = TxBody.decode(raw.bodyBytes);
  const authInfo = AuthInfo.decode(raw.authInfoBytes);
  const messages = body.messages.map((m) => {
    let value = null;
    try {
      value = reg().decode(m);
    } catch {
      /* unknown type: keep the type url */
    }
    return { typeUrl: m.typeUrl, value };
  });
  const hybrids = [...body.extensionOptions, ...body.nonCriticalExtensionOptions].filter((e) => e.typeUrl === HYBRID_SIG_TYPE_URL);
  const hybrid = hybrids.length ? decodeHybridExtension(hybrids[0].value) : null;
  // B0: the body the ML-DSA signature covers (no hybrid extension).
  const b0 = TxBody.encode(
    TxBody.fromPartial({
      ...body,
      extensionOptions: body.extensionOptions.filter((e) => e.typeUrl !== HYBRID_SIG_TYPE_URL),
      nonCriticalExtensionOptions: body.nonCriticalExtensionOptions.filter((e) => e.typeUrl !== HYBRID_SIG_TYPE_URL),
    }),
  ).finish();
  return {
    raw,
    body,
    authInfo,
    messages,
    memo: body.memo,
    hybrid,
    hybridCount: hybrids.length,
    b0,
    signerInfos: authInfo.signerInfos.map((s) => ({ pubkeyType: s.publicKey?.typeUrl ?? null, pubkey: s.publicKey?.value ?? null, sequence: s.sequence })),
    fee: { amount: authInfo.fee?.amount ?? [], gasLimit: authInfo.fee?.gasLimit ?? 0n, payer: authInfo.fee?.payer ?? "", granter: authInfo.fee?.granter ?? "" },
    signatures: raw.signatures,
  };
}
