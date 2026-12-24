import { test } from "node:test";
import assert from "node:assert/strict";
import { graftLogs, hasLogs } from "../src/evm/simulate.js";

test("events from the fork are grafted onto the node's call tree of the same shape", () => {
  const node = { type: "CALL", to: "0xa", input: "0x01", calls: [{ type: "CALL", to: "0xb", input: "0x02" }] };
  const fork = { type: "CALL", to: "0xa", input: "0x01", gasUsed: "0x10", logs: [{ topics: ["0x1"] }], calls: [{ type: "CALL", to: "0xb", input: "0x02", logs: [{ topics: ["0x2"] }] }] };
  assert.equal(hasLogs(node), false);
  graftLogs(node, fork);
  assert.equal(hasLogs(node), true);
  assert.equal(node.logs[0].topics[0], "0x1");
  assert.equal(node.calls[0].logs[0].topics[0], "0x2");
  assert.equal(node.gasUsed, undefined);
});
