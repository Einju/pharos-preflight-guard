# Submission Boundary & Fee Attribution Proof

- **Environment**: Pharos Atlantic Testnet (Chain ID `688689`)
- **Secret Scan**: Passed configured-key and assignment checks
- **Attribution Method**: Per-transaction `0x53` envelope, `receipt.gasUsed * effectiveGasPrice`, sender balance delta, and decoded Payer policy logs (independent of shared Vault balance noise).

## Confirmed On-Chain Transactions

| Step / Boundary | Type | Receipt Status | Sender | Actual Gas Fee | Fee Bearer | Explorer Link |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `warmup-1-valid-sponsored-tx` | `0x53` | SUCCESS (0x1) | `0x2e1AD52A...` | `undefined PROS` | Payer (0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356) via SponsorRegistry | [0x8411b0954b...](https://atlantic.pharosscan.xyz/tx/0x8411b0954b95bcd5e93179ed569ae1d85116c87b5914aca600b0ce6df0092154) |
| `warmup-2-over-quota-rejection` | `0x53` | SUCCESS (0x1) | `0x2e1AD52A...` | `undefined PROS` | Payer (0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356) via SponsorRegistry | [0x53022ded49...](https://atlantic.pharosscan.xyz/tx/0x53022ded49fa5904b80e74eea421e4786006d622bee79f7cc9116bb3bdc0df7a) |
| `send-slot-WARMUP` | `0x53` | REVERTED (0x0) | `0x2e1AD52A...` | `undefined PROS` | Unconfirmed | [0x7cefc12612...](https://atlantic.pharosscan.xyz/tx/0x7cefc1261218eb82b780c2fdb3c9d3852f1487ada297a2666eca5f25290f3c1b) |
| `01-identity-and-call-isolation/cSpoofAttempt` | `0x53` | REVERTED (0x0) | `0x4640a493...` | `0.000029108 PROS` | Sender (0x4640a49346947178367cB2bcCF3B2044150005a7) | [0x3c8c63cfa6...](https://atlantic.pharosscan.xyz/tx/0x3c8c63cfa64b78d09cdbe66442f4ef358638b80eef5112817c794d263db808d4) |
| `01-identity-and-call-isolation/aTamperAttempt` | `0x53` | REVERTED (0x0) | `0x747f11C6...` | `0.000027399 PROS` | Sender (0x747f11C6005adE4375267747Cb9b8Ce7D73a5CDF) | [0x8f05fbb8ee...](https://atlantic.pharosscan.xyz/tx/0x8f05fbb8ee32fa45cdaf2c24663457a9913d9bfc1408eb0c39e9dd160bf0d1f2) |
| `01-identity-and-call-isolation/bControlAttempt` | `0x53` | SUCCESS (0x1) | `0x6718CC1F...` | `0.000034266 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | [0x037a27fb13...](https://atlantic.pharosscan.xyz/tx/0x037a27fb1322e98987038b65841f3d0fb72d1e30ca9584310e393f78e8508687) |
| `02-revert-and-ledger-forensics/aRevertStep` | `0x53` | REVERTED (0x0) | `0x747f11C6...` | `0.000034233 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | [0x1be2dc50de...](https://atlantic.pharosscan.xyz/tx/0x1be2dc50de7bcc75f60346de61daa65b8c2016fabd7ef600c858dc64564a7ac6) |
| `02-revert-and-ledger-forensics/aDirectWillPayStep` | `0x2` | SUCCESS (0x1) | `0x747f11C6...` | `0.000029938 PROS` | Sender (0x747f11C6005adE4375267747Cb9b8Ce7D73a5CDF) | [0x5551c2e10a...](https://atlantic.pharosscan.xyz/tx/0x5551c2e10a0c4daa9368ada1c0b44f34414bf4de58affb11264588c1e2693043) |

## Reproduction Commands

```bash
cp .env.example .env   # Reviewer populates held-back A / B / C test keys
npm ci
./lab preflight
npm run challenge:01 -- --broadcast
npm run challenge:02 -- --broadcast
```
