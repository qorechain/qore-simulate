# Contributing

Issues and pull requests are welcome.

## Build and test

```sh
npm ci
npm test
```

Node.js 20 or later. Foundry's `anvil` is optional for the tests and recommended for local fork
traces. `cd contracts && forge build` builds the demo contracts.

`src/native/chain-errors.json` is generated: `node scripts/gen-error-table.mjs <qorechain-core>
<cosmos-sdk> <cosmos-evm>` over checkouts of the public sources.

## Pull requests

- Keep changes focused and add tests for behaviour changes.
- The tool never signs or sends transactions; keep it that way.
- Never commit keys, mnemonics or `.env` files.

## Security

Do not open public issues for security problems; see [SECURITY.md](SECURITY.md).
