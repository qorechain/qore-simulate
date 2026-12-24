# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-24

First public release.

### Added

- `qore-sim` CLI and a local web UI (`qore-sim ui`, 127.0.0.1 only).
- EVM: `evm call` and `evm deploy` simulate with optional state overrides and show the call tree,
  decoded events, state changes, gas against the 16,777,216 per-transaction cap and the node's RPC
  gas ceiling, and the revert reason with the frame it came from. `evm tx <hash>` debugs a mined
  transaction.
- Tracing from the node's `debug_traceCall` / `debug_traceTransaction` when an endpoint serves them
  (found on the second testnet endpoint set), with a local anvil fork as fallback and cross-check.
  Every result names the source of each part.
- Native: `native simulate` for signed or unsigned transactions (gas, events, decoded failures for
  every codespace of the chain's public modules) and a local preflight for the checks the node's
  simulation skips (hybrid post-quantum signature, fee, sequence, gas limit). `native tx <hash>`
  looks up a transaction and explains a refused one.
- `caps`: what an endpoint serves and what would enable the rest.
- `--json` output, `--network mainnet` for read-only simulation, `--endpoint-set 2`.
- Depends on `@qorechain/sdk` and `@qorechain/evm` `^0.17.1`.

[0.1.0]: https://github.com/qorechain/qore-simulate/releases/tag/v0.1.0
