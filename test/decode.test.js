import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeAbiParameters, encodeErrorResult, encodeFunctionData, encodeEventTopics } from "viem";
import { decodeRevert, decodeCall, decodeLog, normalizeAbis, decodeOutput } from "../src/evm/decode.js";

const router = JSON.parse(readFileSync(new URL("./fixtures/Router.json", import.meta.url)));
const vault = JSON.parse(readFileSync(new URL("./fixtures/Vault.json", import.meta.url)));
const abi = normalizeAbis([router, vault]);

test("normalizeAbis accepts artifacts, raw arrays and JSON strings", () => {
  assert.equal(normalizeAbis([router]).length, router.abi.length);
  assert.equal(normalizeAbis(router.abi).length, router.abi.length);
  assert.equal(normalizeAbis([JSON.stringify(vault.abi)]).length, vault.abi.length);
  assert.deepEqual(normalizeAbis(undefined), []);
});

test("Error(string) revert", () => {
  const data = `0x08c379a0${encodeAbiParameters([{ type: "string" }], ["x must be below 10"]).slice(2)}`;
  assert.deepEqual(decodeRevert([], data), { kind: "error_string", reason: "x must be below 10", signature: "Error(string)" });
});

test("Panic(uint256) revert names the code", () => {
  const data = `0x4e487b71${encodeAbiParameters([{ type: "uint256" }], [0x11n]).slice(2)}`;
  const r = decodeRevert([], data);
  assert.equal(r.kind, "panic");
  assert.match(r.reason, /0x11: arithmetic overflow/);
});

test("custom error from the ABI, unknown error without it, empty revert", () => {
  const data = encodeErrorResult({ abi: vault.abi, errorName: "TooLarge", args: [5000n, 1000n] });
  const r = decodeRevert(abi, data);
  assert.equal(r.kind, "custom_error");
  assert.equal(r.reason, "TooLarge(amount=5000, limit=1000)");
  assert.equal(decodeRevert([], data).kind, "unknown");
  assert.equal(decodeRevert(abi, "0x").kind, "empty");
});

test("calldata, outputs and events decode", () => {
  const input = encodeFunctionData({ abi: router.abi, functionName: "route", args: [3n] });
  const c = decodeCall(abi, input);
  assert.equal(c.function, "route(uint256)");
  assert.deepEqual(c.args, [{ name: "n", type: "uint256", value: "3" }]);
  assert.deepEqual(decodeOutput(abi, input, encodeAbiParameters([{ type: "uint256" }], [120n])), [{ name: "t", type: "uint256", value: "120" }]);
  assert.equal(decodeCall(abi, "0xdeadbeef").function, undefined);
  const who = "0x0000000000000000000000000000000000001234";
  const topics = encodeEventTopics({ abi: vault.abi, eventName: "Deposited", args: { who } });
  const log = decodeLog(abi, { address: "0x1", topics, data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [10n, 70n]) });
  assert.equal(log.name, "Deposited");
  assert.deepEqual(log.args.map((a) => a.value), [who, "10", "70"]);
  assert.equal(decodeLog([], { address: "0x1", topics, data: "0x" }).event, null);
});
