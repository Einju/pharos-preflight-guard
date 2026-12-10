# guard/lib/

Only one file here is vendored in this repo:

- `sponsored_tx.js` — copied unmodified from the starter kit. It carries an
  SPDX `Apache-2.0` header, so vendoring it with credit is fine.

The other two libs the guard imports are **fetched at setup time, not
committed**, because the upstream repository ships no `LICENSE` file and
those two files carry no license header (checked 10 Dec 2026):

- `env_and_rpc.mjs` — RPC helpers + config loader
- `gas_sizer.mjs` — 0x53 gas sizing + upfront budget calculator

Run `npm run setup` (see `scripts/setup.mjs`) to download them from the
pinned starter-kit commit `9e5d8d6` and verify their SHA-256 checksums
before they are written here. They are gitignored: never commit them.
