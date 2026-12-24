import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeFrame, collectLogs, revertOrigin, renderTree, anyPrecompile } from "../src/evm/calltree.js";
import { normalizeAbis } from "../src/evm/decode.js";

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url)));
const abi = normalizeAbis([fx("Router.json"), fx("Vault.json")]);

test("success tree (recorded from a fork of diana): nested calls, logs in order", () => {
  const t = normalizeFrame(abi, fx("calltrace-route2.json"));
  assert.equal(t.call.name, "route");
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[0].call.name, "deposit");
  const logs = collectLogs(t);
  // Execution order: both deposits, then the router's own event.
  assert.deepEqual(logs.map((l) => l.name), ["Deposited", "Deposited", "Routed"]);
  assert.equal(revertOrigin(t), null);
  assert.ok(renderTree(t).some((l) => l.includes("deposit(")));
});

test("revert tree: origin is the nested frame, custom error decoded", () => {
  const t = normalizeFrame(abi, fx("calltrace-routebig.json"));
  const o = revertOrigin(t);
  assert.equal(o.path, "0.0");
  assert.equal(o.call.name, "deposit");
  assert.equal(o.revert.reason, "TooLarge(amount=5000, limit=1000)");
  assert.equal(collectLogs(t).length, 0);
});

test("precompile frames are flagged", () => {
  const raw = { type: "CALL", from: "0x1", to: "0x0000000000000000000000000000000000000800", input: "0x", gasUsed: "0x10", calls: [] };
  const t = normalizeFrame([], { type: "CALL", from: "0x1", to: "0x2", input: "0x", gasUsed: "0x20", calls: [raw] }, new Set(["0x0000000000000000000000000000000000000800"]));
  assert.equal(anyPrecompile(t), true);
});

test("out-of-gas frames say so instead of 'no reason'", () => {
  const t = normalizeFrame([], { type: "CALL", from: "0x1", to: "0x2", input: "0x", gasUsed: "0x20", error: "out of gas", calls: [] });
  assert.equal(t.revert.reason, "out of gas");
});
