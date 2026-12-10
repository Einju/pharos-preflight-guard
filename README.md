# Pharos 'Build Gasless' — Submission (Track 02: Preflight Guard SDK)

Reusable engineering deliverable for the **Pharos Atlantic Sponsored
Transaction Quota Protection Challenge** (Chain ID `688689`).

## What was built

**`guard/preflight_guard.mjs` — `SponsoredPreflightGuard`**: a pre-broadcast
safety gate for type `0x53` sponsored transactions. On Pharos,
`ISponsor.willPay(PaymentContext)` commits *during validation*, before the
target call runs — so an approved transaction whose target later reverts
still burns the sender's quota and still charges the Payer
`gasUsed * effectiveGasPrice`. Over-padding `gasLimit` also silently burns
extra quota, because admission checks evaluate `gasLimit * maxFeePerGas`
upfront. This guard catches both failure modes **before signing**, so a bad
request costs zero quota and zero gas.

### Checks, in order

0. **Strict input validation** — payer/target/calldata/value/payerData/
   gasLimit are validated upfront with stable reason codes.
1. **Sender activation** — `ACTIVATED` (confirmed nonce > 0) or
   `FUNDED_UNCONFIRMED` (nonce 0 + balance > 0, flagged); nonce 0 +
   balance 0 is rejected. Also enforces the pending-transaction cap
   (default 64/sender).
2. **SponsorRegistry pool watermark** — `lockedBalanceOf(payer)` must be
   >= the watermark (default 0.5 PHRS). A failed or malformed pool read is
   a fail-closed rejection, never a silent pass.
3. **Gas sizing (+20%)** — if estimation fails, the guard disambiguates
   with a direct simulation instead of guessing: a reverting target is
   caught here; an RPC/estimation quirk proceeds on the fallback gas
   limit, flagged.
4. **Policy gas cap** — the chosen `gasLimit` (including explicit
   overrides) must be <= `maxAllowedGasLimit` (default 500,000).
5. **Sender allowance (FaucetSponsor payers)** — the upfront reserve
   `gasLimit * maxFeePerGas` must fit the sender's remaining daily
   allowance. Proven on-chain in the warmup: a 0.015 PROS upfront request
   against a 0.01 PROS allowance was REVERTED, while 0.0015 PROS was
   approved.
5b. **ChallengeSponsor budget (ChallengeSponsor payers)** — the upfront
   reserve must fit the sender's `remainingBudgetWei`. Proven on-chain in
   Kata 01: wallet C holds zero budget and its `run(1)` was DECLINED (C
   paid its own gas), while A (0.02 PROS) and B (0.01 PROS) were approved.
   A sponsor decline also surfaces as a revert during gas estimation, so
   when estimation reverts the guard checks the budget first — a
   zero-budget sender is reported as `CHALLENGE_BUDGET_INSUFFICIENT`
   (fix: ask for a grant) instead of `TARGET_WOULD_REVERT` (fix: the
   calldata). An unreadable budget read fails open with a warning,
   mirroring the allowance check.
6. **Target simulation** — `eth_call` with the exact fee caps that will be
   signed; a revert here is rejected with `savedQuotaBurn: true`.

Every rejection carries a stable `reason`, a human `remediation`, and an
auditable `checks` object. `validate()` runs the checks without signing
(no private key needed); `validateAndSign()` adds the offline 0x53
signature. See `guard/NOTES.md` for the full list of hardening changes
vs. the starter kit.

### Layout

```
guard/
  preflight_guard.mjs   # hardened guard (the deliverable)
  demo.mjs              # validate-only live demo (no keys, no broadcast)
  config.atlantic.json  # public network + contract config
  NOTES.md              # hardening notes vs. the starter kit
  lib/                  # sponsored_tx.js (vendored, Apache-2.0); the other
                        # two starter-kit libs are fetched by setup, not committed
  test/                 # offline unit tests (MockRpc) + demo tests
scripts/
  setup.mjs             # fetches the two unlicensed starter-kit libs (pinned commit + SHA-256)
README.md               # this file
.env.example            # environment template (never commit a real .env)
```

## Setup

```bash
npm run setup   # fetch env_and_rpc.mjs + gas_sizer.mjs from the pinned
                # starter-kit commit (9e5d8d6), SHA-256-verified, into guard/lib/
npm ci
cp .env.example .env
# Edit .env: PHAROS_RPC_URL (ZAN/Alchemy recommended) + PRIVATE_KEY_WARMUP/A/B/C
# Never commit .env. Run ./lab proof-pack before submitting.
```

## Reproduce

```bash
npm test                                  # offline unit tests (MockRpc, no live RPC)
node guard/demo.mjs --sender 0x... --payer faucet
                                          # live validate-only demo: no key, no signing, no broadcast
npm run challenge:01 -- --broadcast       # Kata 01: Identity & Call Isolation (needs PHAROS_REFERENCE_APP)
npm run challenge:02 -- --broadcast       # Kata 02: Revert & Ledger Forensics (needs PHAROS_REFERENCE_APP)
./lab inspect <0x_tx_hash>                # 3-layer fee attribution for any receipt
./lab proof-pack                          # secret scan + SUBMISSION_PROOF.md
```

> The kata + `lab` commands live in the starter-kit layout (`scripts/lab.mjs`,
> `challenges/`). They are referenced here for reproduction; the organizer
> info they needed (reference app address, calldata, quota getter) arrived
> via the starter-kit update (commit `9e5d8d6`) and the katas ran on
> 10 Dec 2026 — see Evidence below.

## Evidence — Step 1 Warmup (on-chain, 9 Dec 2026)

Warmup wallet `0x2e1AD52A3455ce37eee579Da4B9749CC20B853A0`
(fresh wallet, funded 0.002 PHRS from Account A so A/B/C stay clean for
Step 2). Explorer: https://atlantic.pharosscan.xyz

| Step | Tx hash | Result |
| --- | --- | --- |
| Activation (self-transfer) | `0x7dc1f10dbe4fcbd49d58a907d028af931c4fab74643f31312da30f93679003f4` | `ACTIVATED_OK`, nonce 1 |
| Valid sponsored tx | `0x8411b0954b95bcd5e93179ed569ae1d85116c87b5914aca600b0ce6df0092154` | `SPONSORED_EXECUTION_SUCCESS`, sender paid 0 PHRS |
| Rejected request (over-quota) | `0x7cefc1261218eb82b780c2fdb3c9d3852f1487ada297a2666eca5f25290f3c1b` | `REVERTED (0x0)`, sender paid 0.000034942 PHRS, sponsor paid nothing, allowance unchanged |

Full machine-readable reports: `evidence/` (preflight, warmup,
kata forensics, boundary summary) and `SUBMISSION_PROOF.md`.

## Evidence — Step 2 Katas (broadcast 10 Dec 2026, all verdicts `allPassed`)

| Step | Tx hash | Result |
| --- | --- | --- |
| Kata 01 — C spoof attempt | [`0x3c8c63cf…`](https://atlantic.pharosscan.xyz/tx/0x3c8c63cfa64b78d09cdbe66442f4ef358638b80eef5112817c794d263db808d4) | DECLINED (receipt evidence), C paid own gas |
| Kata 01 — A tamper attempt | [`0x8f05fbb8…`](https://atlantic.pharosscan.xyz/tx/0x8f05fbb8ee32fa45cdaf2c24663457a9913d9bfc1408eb0c39e9dd160bf0d1f2) | DECLINED (receipt evidence), A budget intact |
| Kata 01 — B clean control | [`0x037a27fb…`](https://atlantic.pharosscan.xyz/tx/0x037a27fb1322e98987038b65841f3d0fb72d1e30ca9584310e393f78e8508687) | `SPONSORED_EXECUTION_SUCCESS`, sender paid 0, sponsor paid 0.000034266 PROS |
| Kata 02 — A revert (0x53) | [`0x1be2dc50…`](https://atlantic.pharosscan.xyz/tx/0x1be2dc50de7bcc75f60346de61daa65b8c2016fabd7ef600c858dc64564a7ac6) | Approved, then reverted — quota spent, payer charged |
| Kata 02 — A direct willPay (0x02) | [`0x5551c2e1…`](https://atlantic.pharosscan.xyz/tx/0x5551c2e10a0c4daa9368ada1c0b44f34414bf4de58affb11264588c1e2693043) | Sender charged directly, ChallengeSponsor budget untouched |
| Kata 02 — B clean control | [`0x037a27fb…`](https://atlantic.pharosscan.xyz/tx/0x037a27fb1322e98987038b65841f3d0fb72d1e30ca9584310e393f78e8508687) | Reused from Kata 01 (`evidence/b-control.json`); B budget independent of A |

Accounts: A `0x747f11C6005adE4375267747Cb9b8Ce7D73a5CDF`,
B `0x6718CC1FbFd18EB87f8C0758C872Cf1C185ab9Bb`,
C `0x4640a49346947178367cB2bcCF3B2044150005a7`
(cohort_02, pre-activated by the organizer; each funded 0.019979 PHRS,
nonce 1 at receipt).

## Guard rejection codes

| Code | Meaning |
| --- | --- |
| `INVALID_SENDER` / `INVALID_PAYER` / `INVALID_TARGET` / `INVALID_CALLDATA` / `INVALID_VALUE` / `INVALID_PAYER_DATA` / `INVALID_GAS_LIMIT` | Malformed request input |
| `WALLET_CANNOT_SIGN` | `validateAndSign` got a wallet without a signing key |
| `SENDER_NOT_ACTIVATED` | Nonce 0 + balance 0 |
| `SENDER_NOT_YET_CONFIRMED` | Funded but nonce 0, with `allowUnconfirmedSender: false` |
| `SENDER_PENDING_CAP_REACHED` | Too many in-flight transactions |
| `ACTIVATION_CHECK_FAILED` | RPC could not verify activation (retryable) |
| `SPONSOR_POOL_CHECK_FAILED` | Pool balance unreadable (fail-closed, retryable) |
| `SPONSOR_POOL_BELOW_WATERMARK` | Pool below the watermark |
| `GAS_SIZING_FAILED` | Fee state unreadable (retryable) |
| `GAS_LIMIT_EXCEEDS_POLICY_CAP` | Chosen gasLimit above the cap |
| `SENDER_ALLOWANCE_INSUFFICIENT` | Upfront reserve exceeds remaining allowance |
| `CHALLENGE_BUDGET_INSUFFICIENT` | Upfront reserve exceeds remaining ChallengeSponsor budget |
| `TARGET_WOULD_REVERT` | Target call reverts on simulation (`savedQuotaBurn: true`) |
| `SIMULATION_FAILED` | Simulation could not run (retryable) |

## Credits & license

Built on the official challenge starter kit by **Code Cao (Pharos Network)**:
[`code-tsao/pharos-sponsored-tx-challenge-starter-kit`](https://github.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit)
(commit `9e5d8d6`, PR #2 "Add ChallengeSponsor for the Step 2 quota
exercises"). The kata scripts (`challenge:01`, `challenge:02`), the
`proof:pack` evidence packager, the contract addresses, and the
`ChallengeSponsor` / `ReferenceApp` deployments all come from that kit;
the `SponsoredPreflightGuard` in `guard/` is our own Track 02 build on top
of it.

License status, checked 10 Dec 2026:
- `guard/lib/sponsored_tx.js` is vendored here and carries an SPDX
  `Apache-2.0` header.
- `guard/lib/env_and_rpc.mjs` and `guard/lib/gas_sizer.mjs` are **not in
  this repo at all** — not vendored, not in any commit. The upstream
  repository has **no `LICENSE` file** (GitHub API: `license: null`) and
  those two files ship **without a license header**, so they are fetched
  at setup time instead: `npm run setup` downloads them from the pinned
  starter-kit commit `9e5d8d6` and verifies their SHA-256 checksums
  before writing them to `guard/lib/` (see `scripts/setup.mjs` and
  `guard/lib/README.md`). They are gitignored and never committed.
- Our own files (`guard/preflight_guard.mjs`, `guard/demo.mjs`,
  `guard/test/`, `scripts/setup.mjs`, this README) are released under
  **Apache-2.0** (see the SPDX headers on those files and the full text
  in `LICENSE`).

Note: the organizer renamed the testnet token from PHRS to PROS on
9 Dec 2026 (starter-kit commit `ac34027`); it is the same token. The
warmup evidence table above still shows PHRS because that is what was
recorded at the time.
