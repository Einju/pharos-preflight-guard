# NOTES — Hardened Preflight Guard (Track 02)

Perbandingan dengan starter `tracks/02-preflight-guard/preflight_guard.mjs`
dan alasan setiap perubahan. API publik dipertahankan agar kompatibel dengan
Track 03 (`runGaslessAgentAction`): `new SponsoredPreflightGuard(rpc, config,
options)` + `validateAndSign(wallet, txRequest)`.

## Yang diubah

### 1. Validasi input yang ketat (baru)
- **Starter:** `payer`, `to`, `data`, `value`, `payerData` dipakai mentah.
  Payer nol baru ketahuan di `signSponsoredTransaction` (setelah semua RPC
  call), alamat malformed melempar error mentah ethers, `value` negatif
  lolos sampai RLP encoding.
- **Hardened:** semua field divalidasi di awal dengan alasan yang stabil
  (`INVALID_PAYER`, `INVALID_TARGET`, `INVALID_CALLDATA`, `INVALID_VALUE`,
  `INVALID_PAYER_DATA`, `INVALID_GAS_LIMIT`, `INVALID_SENDER`) + remediasi.
  `to` wajib ada — guard ini untuk sponsored *calls*, bukan sponsored
  deployments. `txRequest.gasLimit` didukung sebagai override eksplisit
  (seperti `--gas-limit` di `./lab send`) dan tetap tunduk pada gas cap.

### 2. Validasi constructor (baru)
- **Starter:** config/rpc/options tidak divalidasi; config yang hilang
  melempar `TypeError` samar di tengah jalan.
- **Hardened:** constructor melempar `TypeError`/`RangeError` yang jelas
  untuk rpc tanpa `.call`, `chainId` tidak valid, `sponsorRegistry` bukan
  alamat, watermark negatif, gas cap <= 0, pending cap <= 0. Nilai default
  gas digabung dari `config.atlantic.json` supaya `sizeSponsoredGas` tidak
  pernah membaca field yang hilang.

### 3. Cek aktivasi yang benar (diperbaiki)
- **Starter:** sender dianggap aktif bila `latestNonce > 0 OR balance > 0`,
  tanpa membedakan keduanya; `pendingNonce` diambil tapi tidak dipakai
  untuk apa pun selain signing.
- **Hardened:** tiga status eksplisit — `ACTIVATED` (nonce > 0),
  `FUNDED_UNCONFIRMED` (nonce 0 + balance > 0; bisa dipakai menurut README
  kit — "receiving faucet funds creates the account, even at nonce zero" —
  tapi di-flag supaya caller bisa menjalankan activation self-transfer
  dulu), dan `NOT_ACTIVATED` (nonce 0 + balance 0 → ditolak).
  Opsi `allowUnconfirmedSender: false` mengubah status tengah menjadi
  penolakan `SENDER_NOT_YET_CONFIRMED`. Kegagalan baca RPC di tahap ini
  menjadi penolakan `ACTIVATION_CHECK_FAILED` (retryable), bukan throw.

### 4. Pending-transaction cap (baru)
- **Starter:** tidak ada. `./lab` (`executeSponsoredStep`) mengecek cap 64
  pending/tx per sender, tapi guard menandatangani tanpa mengeceknya.
- **Hardened:** `inFlight = pendingNonce - latestNonce`; bila `>= cap`
  (default dari `config.network.publicRpcLimits.maxPendingTxPerAccount`,
  fallback 64) → `SENDER_PENDING_CAP_REACHED` dengan remediasi menunggu
  konfirmasi. Mencegah menandatangani tx yang node/RPC akan tolak.

### 5. Pool watermark fail-closed (diperbaiki)
- **Starter:** `BigInt(poolRaw)` tanpa try/catch — respons `eth_call`
  yang kosong/malformed (`0x`) melempar exception mentah; penolakan di
  bawah watermark tidak punya remediasi.
- **Hardened:** respons kosong/malformed → `SPONSOR_POOL_CHECK_FAILED`
  (fail-closed, retryable bila network error). Di bawah watermark →
  `SPONSOR_POOL_BELOW_WATERMARK` + saldo pool + remediasi (top up pool
  atau ganti payer). Alasan: guard tidak boleh memberi lampu hijau saat
  state pool payer tidak diketahui.

### 6. Estimasi gagal tidak lagi disamakan dengan revert (diperbaiki — inti)
- **Starter:** `eth_estimateGas` gagal → langsung
  `SPONSORED_ESTIMATE_FAILED` tanpa alasan. Padahal `eth_estimateGas`
  gagal PERSIS saat target call revert (Kata 02 mencatat ini: estimation
  ikut revert pada `run(0)`) — jadi kasus terpenting guard (menangkap
  revert bisnis) justru tidak pernah mencapai simulasi.
- **Hardened:** bila estimasi gagal, guard menjalankan simulasi `eth_call`
  untuk membedakan: simulasi revert → `TARGET_WOULD_REVERT`
  (`savedQuotaBurn: true`); simulasi sukses → lanjut dengan fallback gas
  limit (perilaku kit yang terdokumentasi untuk call yang estimasinya
  revert) dan di-flag `estimationFallback: true`; simulasi gagal karena
  RPC → `SIMULATION_FAILED` (retryable). Klasifikasi error memakai
  `CALL_EXCEPTION` / `UNPREDICTABLE_GAS_LIMIT` / revert data sebagai
  sinyal revert, dan pola timeout/429/koneksi sebagai sinyal RPC.

### 7. Gas cap ditegakkan pada limit yang dipilih (diperbaiki)
- **Starter:** cap hanya dicek pada limit hasil estimasi; tidak ada jalur
  explicit gas limit di guard.
- **Hardened:** cap dicek pada `gasPlan.gasLimit` final — termasuk override
  eksplisit dari caller. Penolakan menyertakan `computedGasLimit` dan
  remediasi. Alasan: limit besar diam-diam membakar kuota ekstra di
  `willPay` (aturan #2 README kit).

### 8. Cek allowance sender (baru — pelajaran warmup Step 1)
- **Starter:** tidak ada. Padahal `willPay` mengecek upfront reserve
  `gasLimit * maxFeePerGas` terhadap allowance.
- **Hardened:** untuk payer FaucetSponsor, guard membaca
  `allowanceOf(sender)` dan menolak bila upfront reserve melebihi sisa
  allowance (`SENDER_ALLOWANCE_INSUFFICIENT` + sisa vs kebutuhan +
  remediasi tunggu periode berikut / kecilkan reserve). Ini persis yang
  terbukti on-chain di warmup: request upfront 0,015 PHRS terhadap
  allowance 0,01 PHRS di-REVERT, sementara 0,0015 PHRS di-approve.
  Bila allowance tidak bisa dibaca → fail-OPEN dengan warning (mengikuti
  pola "optional diagnostic" di `lib/forensics.mjs`): allowance yang tidak
  diketahui tidak boleh memblokir request yang valid; shortfall yang
  pasti tetap ditolak keras. Untuk payer TargetSponsor, cek dilewati
  (tidak ada getter kuota yang diketahui) dan
  dicatat di `checks.allowance`.

### 8b. Cek budget ChallengeSponsor (baru — 10 Des 2026, pelajaran Kata 01)
- **Sebelumnya:** guard hanya mengenal cek allowance FaucetSponsor.
  ChallengeSponsor memakai getter berbeda (`remainingBudgetWei`) dan
  mode kegagalan intinya adalah budget habis — persis yang dibuktikan
  Kata 01: wallet C (zero budget) `run(1)`-nya di-DECLINE dan C yang
  membayar gas sendiri, sementara A (0,02 PROS) dan B (0,01 PROS)
  di-approve.
- **Sekarang:** untuk payer ChallengeSponsor, guard membaca
  `remainingBudgetWei(sender)` dan menolak bila upfront reserve melebihi
  sisa budget (`CHALLENGE_BUDGET_INSUFFICIENT` + sisa vs kebutuhan +
  remediasi minta grant / kecilkan reserve). Bila tidak bisa dibaca →
  fail-OPEN dengan warning, mengikuti pola cek allowance. Untuk payer
  lain, cek dilewati dan dicatat di `checks.challengeBudget`.
- **Disambiguasi revert yang diperbaiki:** penolakan sponsor juga muncul
  sebagai revert saat estimasi gas — jadi sender zero-budget tidak pernah
  mencapai cek budget di langkah 5b karena guard sudah berhenti di
  langkah 3 dengan alasan yang salah (`TARGET_WOULD_REVERT`, remediasi:
  "perbaiki calldata"). Sekarang, bila simulasi revert saat disambiguasi
  estimasi, guard mengecek budget dulu: budget tidak cukup →
  `CHALLENGE_BUDGET_INSUFFICIENT` (remediasi: minta grant); budget cukup
  → tetap `TARGET_WOULD_REVERT`. Terbukti live: demo C + `run(1)` kini
  ditolak dengan alasan budget, bukan target. Tes offline: 6 tes baru
  (38 total, semua lolos).

### 9. Simulasi memakai fee cap yang akan ditandatangani (dipertahankan + diperbaiki)
- **Starter:** simulasi sudah memakai `gasPlan` fee caps — dipertahankan.
  Tapi hasilnya dibuang: revert reason tidak disalurkan.
- **Hardened:** simulasi dijalankan sekali saja (dipakai ulang bila sudah
  jalan saat disambiguasi estimasi); revert reason/data disalurkan ke
  `detail` (dipotong 240 karakter, di-scrub dari blob hex 64+ karakter
  ala `redactError` kit); gagal RPC → `SIMULATION_FAILED` (retryable).

### 10. Bentuk return yang seragam + audit trail `checks` (baru)
- **Starter:** penolakan punya bentuk berbeda-beda (sebagian tanpa
  remediasi; `savedQuotaBurn` hanya di satu tempat); approval tidak
  mencatat apa yang dicek.
- **Hardened:** setiap penolakan membawa `reason` (kode stabil),
  `remediation` (aksi manusia), `detail`/`retryable` bila relevan.
  Setiap hasil membawa `checks` — aktivasi, pool, gas, allowance,
  simulasi — sehingga approval bisa dipakai sebagai bukti submission dan
  penolakan bisa diaudit tanpa menebak.

### 11. Pemisahan `validate()` dan `validateAndSign()` (baru)
- **Starter:** hanya `validateAndSign` — validasi tidak bisa dijalankan
  tanpa wallet penandatangan.
- **Hardened:** `validate(sender, txRequest)` menjalankan semua cek tanpa
  signing (menerima string alamat atau objek wallet-like) — dipakai demo
  live tanpa private key. `validateAndSign` memanggil `validate` lalu
  menandatangani; wallet tanpa signing key → penolakan
  `WALLET_CANNOT_SIGN`, bukan throw.

## Yang sengaja TIDAK diubah
- Rumus sizing gas (`sizeSponsoredGas`, +20%) dan encoder 0x53
  (`signSponsoredTransaction`) dipakai apa adanya dari kit — keduanya
  sudah terverifikasi (`./lab selfcheck`: 256 roundtrip, `passed: true`).
- Watermark default 0,5 PHRS dan gas cap default 500.000 dipertahankan
  dari starter.
- Selector dan ABI `lockedBalanceOf` / `allowanceOf` sama dengan kit.

## File yang di-vendor / diambil dari starter kit
- `guard/lib/sponsored_tx.js` — disalin byte-identik dari starter kit
  (dipakai guard). Membawa header SPDX Apache-2.0, jadi di-vendor dengan
  kredit.
- `guard/lib/env_and_rpc.mjs` dan `guard/lib/gas_sizer.mjs` — TIDAK ada
  di repo ini (juga tidak di riwayat commit): diambil saat setup lewat
  `npm run setup` (`scripts/setup.mjs`) dari commit starter kit yang
  di-pin (`9e5d8d6`), diverifikasi SHA-256. Alasan: repo upstream tidak
  punya file `LICENSE` dan kedua file itu tanpa header lisensi (dicek
  10 Des 2026). Lihat `guard/lib/README.md`.
- `guard/config.atlantic.json` — disalin dari starter kit (konfigurasi
  publik, tanpa secret; diperbarui 10 Des 2026 ke HEAD `9e5d8d6` — kini
  memuat `challengeSponsor` + `referenceApp`).
- Catatan kompatibilitas: di commit `9e5d8d6`, `gas_sizer.mjs` mengubah
  nama field hasil dari `upfrontReservePhrs` menjadi
  `upfrontReservePros` (dan menambah dukungan `estimateGasCeiling`
  untuk sponsor yang membatasi gasLimit). Guard dan tes di repo ini
  sudah mengikuti nama baru tersebut; field hasil guard sendiri
  (`remainingPros`, `upfrontReservePros`, `balancePros`,
  `watermarkPros`) juga memakai nama PROS.
