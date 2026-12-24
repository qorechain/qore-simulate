import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyCall, chargedGas } from "../src/evm/common.js";
import { binarySearchGas } from "../src/evm/simulate.js";

test("classifyCall: success, revert with data, node-capped out of gas, PQC window refusal", () => {
  assert.deepEqual(classifyCall([], { result: "0x01" }), { status: "success", returnData: "0x01" });
  const rv = classifyCall([], { error: { code: 3, message: "execution reverted: bad", data: "0x08c379a0" + "0".repeat(62) + "20" + "0".repeat(63) + "3" + "626164" + "0".repeat(58) } });
  assert.equal(rv.status, "reverted");
  assert.equal(rv.revert.reason, "bad");
  const oog = classifyCall([], { error: { code: -32000, message: "rpc error: code = Internal desc = out of gas" } }, { nodeCap: 5_000_000n, requested: 16_777_216n });
  assert.deepEqual([oog.status, oog.nodeCapped], ["out_of_gas", true]);
  // The answer diana gave for a sender with no PQC key (recorded 2026-12-22).
  const pqc = classifyCall([], { error: { code: -32000, message: "rpc error: code = Unknown desc = codespace pqc code 26: no open EVM authorisation window: account qor1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqp67rf0d has no usable registered post-quantum key; the EVM lane requires one, like every other lane" } });
  assert.equal(pqc.status, "refused");
  assert.ok(pqc.admission);
});

test("chargedGas applies min_gas_multiplier (diana: 0.5)", () => {
  // Measured on diana: a revert using 24,610 gas under a 120,000 limit was charged 60,000.
  assert.equal(chargedGas(24_610n, 120_000n, "0.5"), 60_000n);
  assert.equal(chargedGas(80_594n, 104_772n, "0.5"), 80_594n);
  assert.equal(chargedGas(21_000n, undefined, "0.5"), 21_000n);
});

test("binarySearchGas finds the threshold within 1.5%", async () => {
  const need = 123_456n;
  let calls = 0;
  const g = await binarySearchGas(async (x) => (calls++, x >= need), 21_000n, 5_000_000n);
  assert.ok(g >= need && g <= (need * 1015n) / 1000n, `got ${g}`);
  assert.ok(calls < 30);
  assert.equal(await binarySearchGas(async () => false, 21_000n, 100_000n), null);
});
