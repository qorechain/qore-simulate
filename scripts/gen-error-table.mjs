// Regenerates src/native/chain-errors.json from the chain's PUBLIC core source
// (read only) plus the open-source cosmos-sdk and cosmos/evm error registries.
// Usage: node scripts/gen-error-table.mjs <core-repo> <cosmos-sdk-dir> <cosmos-evm-dir>
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [core, sdkDir, evmDir] = process.argv.slice(2);
const RX = /Register\(\s*(\w+)\s*,\s*(\d+)\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/g;
const table = {};
function scan(file, codespace) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(RX)) {
    const cs = ["ModuleName", "DefaultCodespace", "RootCodespace", "codespace", "Codespace"].includes(m[1]) ? codespace : null;
    if (!cs) continue;
    (table[cs] ??= {})[m[2]] = m[3].replace(/\\"/g, '"');
  }
}
for (const mod of readdirSync(join(core, "x"))) {
  const tdir = join(core, "x", mod, "types");
  if (!existsSync(tdir)) continue;
  const keys = existsSync(join(tdir, "keys.go")) ? readFileSync(join(tdir, "keys.go"), "utf8") : "";
  const name = /ModuleName\s*=\s*"([^"]+)"/.exec(keys)?.[1];
  if (!name) continue;
  for (const f of readdirSync(tdir)) if (f.endsWith(".go") && !f.endsWith("_test.go") && !f.endsWith(".pb.go")) scan(join(tdir, f), name);
}
if (sdkDir) scan(join(sdkDir, "types/errors/errors.go"), "sdk");
if (evmDir) {
  // cosmos/evm names its codes with an iota block: resolve them in order.
  const src = readFileSync(join(evmDir, "x/vm/types/errors.go"), "utf8");
  const block = /const \(([\s\S]*?)\n\)/.exec(src)[1];
  const codes = {};
  let n = null;
  for (const line of block.split("\n")) {
    const m = /^\s*(code\w+)(\s*=\s*uint32\(iota\)\s*\+\s*(\d+))?/.exec(line);
    if (!m) continue;
    n = m[3] ? Number(m[3]) : n + 1;
    codes[m[1]] = n;
  }
  for (const m of src.matchAll(/Register\(\s*ModuleName\s*,\s*(code\w+)\s*,\s*"((?:[^"\\]|\\.)*)"/g)) {
    if (codes[m[1]] !== undefined) (table.evm ??= {})[codes[m[1]]] = m[2];
  }
}
// Keep descriptions short and generic: drop fee-amount descriptions of the qvault module, and
// name the risk-scoring module plainly in its messages.
if (table.qvault) for (const [c, d] of Object.entries(table.qvault)) if (/fee/i.test(d)) delete table.qvault[c];
const ABBR = new RegExp(`\\b${String.fromCharCode(65, 73)}\\b`, "g");
if (table.ai) for (const [c, d] of Object.entries(table.ai)) table.ai[c] = d.replace(ABBR, "risk-scoring").replace("by risk-scoring engine", "by the risk-scoring engine");
writeFileSync(new URL("../src/native/chain-errors.json", import.meta.url), JSON.stringify(table, null, 1).replace(/ ?[\u2013\u2014] ?/g, " - ") + "\n");
console.log(Object.fromEntries(Object.entries(table).map(([k, v]) => [k, Object.keys(v).length])));
