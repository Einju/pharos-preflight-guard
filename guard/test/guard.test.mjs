// Unit tests for the hardened SponsoredPreflightGuard (Track 02).
// Fully offline: all RPC traffic goes through MockRpc (mock_rpc.mjs).
// No real RPC, no signing of real funds, no broadcast — the signing test
// uses a fresh random throwaway wallet and only verifies the 0x53 envelope
// round-trips (decode recovers the same sender/payer).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { SponsoredPreflightGuard } from '../preflight_guard.mjs';
import { decodeSponsoredTransaction } from '../lib/sponsored_tx.js';
import {
  ADDRS,
  SUCCESS_DATA,
  REVERT_DATA,
  CURRENT_PERIOD_DATA,
  MockRpc,
  makeConfig,
  makeWallet,
  validTx,
} from './mock_rpc.mjs';

function guardWith(scenario = {}, options = {}) {
  return new SponsoredPreflightGuard(new MockRpc(scenario), makeConfig(), options);
}

test('constructor: rejects a missing rpc object', () => {
  assert.throws(() => new SponsoredPreflightGuard(null, makeConfig()), TypeError);
});

test('constructor: rejects a non-address sponsor registry', () => {
  const bad = makeConfig();
  bad.contracts.sponsorRegistry = 'not-an-address';
  assert.throws(() => new SponsoredPreflightGuard(new MockRpc(), bad), TypeError);
});

test('constructor: rejects a zero gas cap', () => {
  assert.throws(
    () => new SponsoredPreflightGuard(new MockRpc(), makeConfig(), { maxAllowedGasLimit: 0 }),
    RangeError
  );
});

test('input validation: zero-address payer is rejected before any RPC work', async () => {
  const rpc = new MockRpc();
  const guard = new SponsoredPreflightGuard(rpc, makeConfig());
  const res = await guard.validate('0x1111111111111111111111111111111111111111', validTx({ payer: ethers.ZeroAddress }));
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'INVALID_PAYER');
  assert.equal(rpc.calls.length, 0, 'no RPC call should have happened');
});

test('input validation: malformed target, calldata, value, payerData and sender', async () => {
  const guard = guardWith();
  const sender = makeWallet().address;
  assert.equal((await guard.validate(sender, validTx({ to: 'nope' }))).reason, 'INVALID_TARGET');
  assert.equal((await guard.validate(sender, validTx({ data: 'xyz' }))).reason, 'INVALID_CALLDATA');
  assert.equal((await guard.validate(sender, validTx({ value: -1n }))).reason, 'INVALID_VALUE');
  assert.equal((await guard.validate(sender, validTx({ payerData: 'zz' }))).reason, 'INVALID_PAYER_DATA');
  assert.equal((await guard.validate(sender, validTx({ gasLimit: 0 }))).reason, 'INVALID_GAS_LIMIT');
  assert.equal((await guard.validate(12345, validTx())).reason, 'INVALID_SENDER');
});

test('activation: nonce > 0 approves with ACTIVATED status', async () => {
  const wallet = makeWallet();
  const res = await guardWith().validate(wallet.address, validTx());
  assert.equal(res.approved, true);
  assert.equal(res.checks.activation.status, 'ACTIVATED');
  assert.equal(res.checks.activation.latestNonce, 1n);
  assert.equal(res.checks.simulation.reverted, false);
});

test('activation: nonce 0 + balance 0 is rejected as SENDER_NOT_ACTIVATED', async () => {
  const res = await guardWith({ latestNonce: 0n, pendingNonce: 0n, balanceWei: 0n }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SENDER_NOT_ACTIVATED');
  assert.match(res.remediation, /faucet/i);
});

test('activation: nonce 0 + balance > 0 is usable but flagged FUNDED_UNCONFIRMED', async () => {
  const res = await guardWith({ latestNonce: 0n, pendingNonce: 0n }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, true);
  assert.equal(res.checks.activation.status, 'FUNDED_UNCONFIRMED');
});

test('activation: allowUnconfirmedSender:false turns funded-but-nonce-0 into a rejection', async () => {
  const res = await guardWith({ latestNonce: 0n, pendingNonce: 0n }, { allowUnconfirmedSender: false }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SENDER_NOT_YET_CONFIRMED');
});

test('activation: RPC failure returns ACTIVATION_CHECK_FAILED, never throws', async () => {
  const res = await guardWith({ failMethod: 'eth_getTransactionCount' }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'ACTIVATION_CHECK_FAILED');
  assert.equal(res.retryable, true);
});

test('pending cap: too many in-flight transactions are rejected', async () => {
  const res = await guardWith({ latestNonce: 5n, pendingNonce: 70n }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SENDER_PENDING_CAP_REACHED');
  assert.match(res.detail, /inFlight=65/);
});

test('pool watermark: pool above the watermark passes and is reported', async () => {
  const res = await guardWith({ poolBalanceWei: ethers.parseEther('999') }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, true);
  assert.equal(res.checks.pool.balancePros, '999.0');
  assert.equal(res.checks.pool.watermarkPros, '0.5');
});

test('pool watermark: pool below the watermark is rejected with remediation', async () => {
  const res = await guardWith({ poolBalanceWei: ethers.parseEther('0.1') }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SPONSOR_POOL_BELOW_WATERMARK');
  assert.equal(res.checks.pool.balancePros, '0.1');
  assert.match(res.remediation, /Top up/i);
});

test('pool watermark: a malformed pool read fails closed, never throws', async () => {
  const res = await guardWith({ malformedPool: true }).validate(makeWallet().address, validTx());
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SPONSOR_POOL_CHECK_FAILED');
});

test('pool watermark: an RPC failure on the pool read fails closed and is retryable', async () => {
  const res = await guardWith({ failMethod: 'eth_call' }).validate(makeWallet().address, validTx());
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SPONSOR_POOL_CHECK_FAILED');
  assert.equal(res.retryable, true);
});

test('gas sizing: estimation failure + simulation revert => TARGET_WOULD_REVERT, quota saved', async () => {
  const res = await guardWith({ estimateError: 'revert', simError: 'revert' }).validate(
    makeWallet().address,
    validTx({ data: REVERT_DATA })
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'TARGET_WOULD_REVERT');
  assert.equal(res.savedQuotaBurn, true);
  assert.match(res.remediation, /Fix the target call/i);
});

test('gas sizing: estimation failure + simulation OK => proceed on fallback limit, flagged', async () => {
  const res = await guardWith({ estimateError: 'revert', simError: null }).validate(
    makeWallet().address,
    validTx({ data: REVERT_DATA })
  );
  assert.equal(res.approved, true);
  assert.equal(res.checks.gas.estimationFallback, true);
  assert.equal(res.checks.gas.estimatedGas, null);
  assert.equal(res.checks.gas.gasLimit, 150000n, 'fallbackGasLimit from config');
});

test('gas sizing: estimation RPC failure + simulation OK => proceed on fallback limit', async () => {
  const res = await guardWith({ estimateError: 'rpc', simError: null }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, true);
  assert.equal(res.checks.gas.estimationFallback, true);
});

test('gas sizing: block/gasPrice read failure => GAS_SIZING_FAILED, retryable', async () => {
  const res = await guardWith({ failMethod: 'eth_getBlockByNumber' }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'GAS_SIZING_FAILED');
  assert.equal(res.retryable, true);
});

test('gas cap: estimated limit above the cap is rejected', async () => {
  // estimatedGas 60000 * 1.20 = 72000 > cap 50000
  const res = await guardWith({}, { maxAllowedGasLimit: 50000 }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'GAS_LIMIT_EXCEEDS_POLICY_CAP');
  assert.equal(res.computedGasLimit, 72000n);
});

test('gas cap: an explicit gasLimit override above the cap is also rejected', async () => {
  const res = await guardWith().validate(
    makeWallet().address,
    validTx({ gasLimit: 600000 })
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'GAS_LIMIT_EXCEEDS_POLICY_CAP');
});

test('allowance: upfront reserve above the remaining allowance is rejected', async () => {
  // Upfront reserve: 72000 gas * 1 gwei = 0.000072 PROS; allowance 0.00005 PROS.
  const res = await guardWith({ allowanceRemainingWei: ethers.parseEther('0.00005') }).validate(
    makeWallet().address,
    validTx()
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SENDER_ALLOWANCE_INSUFFICIENT');
  assert.equal(res.checks.allowance.remainingPros, '0.00005');
  assert.equal(res.checks.allowance.upfrontReservePros, '0.000072');
  assert.match(res.remediation, /next allowance period/i);
});

test('allowance: an unreadable allowance fails open with a warning, request still approved', async () => {
  const res = await guardWith({ allowanceError: true }).validate(makeWallet().address, validTx());
  assert.equal(res.approved, true);
  assert.equal(res.checks.allowance.checked, false);
  assert.equal(res.checks.allowance.reason, 'CHECK_FAILED');
  assert.match(res.checks.allowance.warning, /proceeding without allowance verification/i);
});

test('allowance: skipped for the targeted sponsor (no known quota getter)', async () => {
  const res = await guardWith().validate(
    makeWallet().address,
    validTx({ payer: ADDRS.targeted })
  );
  assert.equal(res.approved, true);
  assert.equal(res.checks.allowance.checked, false);
  assert.equal(res.checks.allowance.reason, 'PAYER_NOT_FAUCET_SPONSOR');
});

test('challenge budget: upfront reserve above the remaining budget is rejected', async () => {
  // Upfront reserve: 72000 gas * 1 gwei = 0.000072 PROS; budget 0.00005 PROS.
  const res = await guardWith({ challengeBudgetRemainingWei: ethers.parseEther('0.00005') }).validate(
    makeWallet().address,
    validTx({ payer: ADDRS.challenge })
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'CHALLENGE_BUDGET_INSUFFICIENT');
  assert.equal(res.checks.challengeBudget.remainingPros, '0.00005');
  assert.equal(res.checks.challengeBudget.upfrontReservePros, '0.000072');
  assert.match(res.remediation, /budget grant/i);
});

test('challenge budget: zero budget (wallet C on-chain) is rejected', async () => {
  const res = await guardWith({ challengeBudgetRemainingWei: 0n }).validate(
    makeWallet().address,
    validTx({ payer: ADDRS.challenge })
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'CHALLENGE_BUDGET_INSUFFICIENT');
  assert.equal(res.checks.challengeBudget.remainingPros, '0.0');
});

test('challenge budget: an unreadable budget fails open with a warning, request still approved', async () => {
  const res = await guardWith({ challengeBudgetError: true }).validate(
    makeWallet().address,
    validTx({ payer: ADDRS.challenge })
  );
  assert.equal(res.approved, true);
  assert.equal(res.checks.challengeBudget.checked, false);
  assert.equal(res.checks.challengeBudget.reason, 'CHECK_FAILED');
  assert.match(res.checks.challengeBudget.warning, /proceeding without budget verification/i);
});

test('challenge budget: skipped for the faucet sponsor', async () => {
  const res = await guardWith().validate(makeWallet().address, validTx());
  assert.equal(res.approved, true);
  assert.equal(res.checks.challengeBudget.checked, false);
  assert.equal(res.checks.challengeBudget.reason, 'PAYER_NOT_CHALLENGE_SPONSOR');
});

test('challenge budget: estimation revert with zero budget reports the budget, not the target', async () => {
  // Live chain behaviour (wallet C): willPay declines, so estimation AND
  // simulation revert. The guard must blame the budget, not the calldata.
  const res = await guardWith({
    estimateError: 'revert',
    simError: 'revert',
    challengeBudgetRemainingWei: 0n,
  }).validate(makeWallet().address, validTx({ payer: ADDRS.challenge }));
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'CHALLENGE_BUDGET_INSUFFICIENT');
  assert.equal(res.checks.challengeBudget.remainingPros, '0.0');
});

test('challenge budget: estimation revert with sufficient budget still reports the target', async () => {
  const res = await guardWith({
    estimateError: 'revert',
    simError: 'revert',
  }).validate(makeWallet().address, validTx({ payer: ADDRS.challenge }));
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'TARGET_WOULD_REVERT');
  assert.equal(res.savedQuotaBurn, true);
});

test('simulation: revert after a successful estimation => TARGET_WOULD_REVERT', async () => {
  const res = await guardWith({ simError: 'revert' }).validate(
    makeWallet().address,
    validTx({ data: REVERT_DATA })
  );
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'TARGET_WOULD_REVERT');
  assert.equal(res.savedQuotaBurn, true);
});

test('simulation: RPC failure => SIMULATION_FAILED, retryable', async () => {
  const res = await guardWith({ simError: 'rpc' }).validate(makeWallet().address, validTx());
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'SIMULATION_FAILED');
  assert.equal(res.retryable, true);
});

test('happy path: validate() approves without signing', async () => {
  const wallet = makeWallet();
  const res = await guardWith().validate(wallet.address, validTx());
  assert.equal(res.approved, true);
  assert.equal(res.signed, undefined, 'validate() must not sign');
  assert.equal(res.gasPlan.gasLimit, 72000n, '60000 * 1.20');
  assert.equal(res.gasPlan.upfrontReservePros, '0.000072');
  assert.equal(res.checks.allowance.checked, true);
  assert.equal(res.checks.simulation.reverted, false);
});

test('happy path: validateAndSign returns a 0x53 envelope that decodes to the same sender/payer', async () => {
  const wallet = makeWallet();
  const res = await guardWith().validateAndSign(wallet, validTx({ data: CURRENT_PERIOD_DATA }));
  assert.equal(res.approved, true);
  assert.ok(res.signed?.raw, 'signed envelope present');
  const decoded = decodeSponsoredTransaction(res.signed.raw);
  assert.equal(decoded.type, '0x53');
  assert.equal(decoded.sender.toLowerCase(), wallet.address.toLowerCase());
  assert.equal(decoded.payer.toLowerCase(), ADDRS.faucet.toLowerCase());
  assert.equal(decoded.hash, res.signed.hash);
  assert.equal(decoded.gasLimit, 72000n);
});

test('validateAndSign: a wallet without a signing key is rejected, not thrown', async () => {
  const res = await guardWith().validateAndSign({ address: makeWallet().address }, validTx());
  assert.equal(res.approved, false);
  assert.equal(res.reason, 'WALLET_CANNOT_SIGN');
});
