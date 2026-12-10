// SPDX-License-Identifier: Apache-2.0
/**
 * Track 02 — SponsoredPreflightGuard (hardened)
 * ============================================================
 * Pre-broadcast safety gate for Pharos Atlantic type 0x53 sponsored
 * transactions (Chain ID 688689).
 *
 * Why this exists: on Pharos, `ISponsor.willPay(PaymentContext)` commits
 * DURING VALIDATION, before the target call runs. If `willPay` approves and
 * the target later reverts, the sender's quota is STILL debited and the
 * Payer STILL pays `gasUsed * effectiveGasPrice`. Over-padding `gasLimit`
 * also silently burns extra quota, because admission checks evaluate
 * `gasLimit * maxFeePerGas` upfront. This guard catches both failure modes
 * BEFORE signing, so a bad request costs zero quota and zero gas.
 *
 * Checks, in order (each failure returns a structured rejection — the guard
 * never throws on runtime input, only the constructor throws on programmer
 * errors such as a malformed config):
 *   0. Strict input validation (addresses, calldata, value, payerData).
 *   1. Sender activation: ACTIVATED (confirmed nonce > 0) or
 *      FUNDED_UNCONFIRMED (nonce 0 + balance > 0 — usable per the kit
 *      README, but flagged so the caller can run the activation
 *      self-transfer first). nonce 0 + balance 0 => SENDER_NOT_ACTIVATED.
 *      Also enforces the pending-transaction cap (default 64/account).
 *   2. SponsorRegistry pool watermark: `lockedBalanceOf(payer)` must be
 *      >= the configured watermark (default 0.5 PROS). A malformed or
 *      failed pool read is a fail-CLOSED rejection, never a silent pass.
 *   3. Gas sizing via `sizeSponsoredGas` (+20% buffer). If estimation
 *      fails, the guard does NOT guess: it runs the target simulation to
 *      disambiguate a business revert (=> TARGET_WOULD_REVERT) from an
 *      RPC/estimation quirk (=> proceed on the fallback gas limit, flagged).
 *   4. Policy gas cap: the chosen `gasLimit` (including an explicit
 *      caller override) must be <= `maxAllowedGasLimit` (default 500k).
 *   5. Sender allowance (FaucetSponsor payers only): the upfront reserve
 *      `gasLimit * maxFeePerGas` must fit inside the sender's remaining
 *      daily allowance (`allowanceOf`). This is the exact check the Step 1
 *      warmup proved on-chain: a 0.015 PROS upfront request against a
 *      0.01 PROS allowance was REVERTED, while a 0.0015 PROS request was
 *      approved. An allowance-read failure is fail-OPEN with a warning
 *      (the kit treats it as an optional diagnostic); a definitive
 *      shortfall is a hard rejection.
 *   6. Target simulation (`eth_call` with the exact fee caps that will be
 *      signed): a revert here => TARGET_WOULD_REVERT with
 *      `savedQuotaBurn: true`.
 *
 * Public API (backward compatible with the starter kit's Track 02/03):
 *   new SponsoredPreflightGuard(rpc, config, options?)
 *   guard.validate(sender, txRequest)            // checks only, no signing
 *   guard.validateAndSign(senderWallet, txRequest) // checks + 0x53 signing
 *
 * `rpc` must expose `call(method, params)` (see `lib/env_and_rpc.mjs`
 * `createAtlanticRpc`). `sender` may be an address string or a wallet-like
 * object with an `.address` field. Return shape:
 *   approved: { approved: true, checks, gasPlan, signed? }
 *   rejected: { approved: false, reason, remediation, detail?, retryable?,
 *               savedQuotaBurn?, checks? }
 * `checks` documents every check that ran, so a rejection is auditable and
 * an approval is usable as submission evidence.
 *
 * Hardening notes vs. the starter (`tracks/02-preflight-guard/`):
 * see NOTES.md in this folder.
 */

import { ethers } from 'ethers';
import { signSponsoredTransaction } from './lib/sponsored_tx.js';
import { sizeSponsoredGas } from './lib/gas_sizer.mjs';

export const REASONS = Object.freeze({
  INVALID_SENDER: 'INVALID_SENDER',
  INVALID_PAYER: 'INVALID_PAYER',
  INVALID_TARGET: 'INVALID_TARGET',
  INVALID_CALLDATA: 'INVALID_CALLDATA',
  INVALID_VALUE: 'INVALID_VALUE',
  INVALID_PAYER_DATA: 'INVALID_PAYER_DATA',
  INVALID_GAS_LIMIT: 'INVALID_GAS_LIMIT',
  WALLET_CANNOT_SIGN: 'WALLET_CANNOT_SIGN',
  SENDER_NOT_ACTIVATED: 'SENDER_NOT_ACTIVATED',
  SENDER_NOT_YET_CONFIRMED: 'SENDER_NOT_YET_CONFIRMED',
  SENDER_PENDING_CAP_REACHED: 'SENDER_PENDING_CAP_REACHED',
  ACTIVATION_CHECK_FAILED: 'ACTIVATION_CHECK_FAILED',
  SPONSOR_POOL_CHECK_FAILED: 'SPONSOR_POOL_CHECK_FAILED',
  SPONSOR_POOL_BELOW_WATERMARK: 'SPONSOR_POOL_BELOW_WATERMARK',
  GAS_SIZING_FAILED: 'GAS_SIZING_FAILED',
  GAS_LIMIT_EXCEEDS_POLICY_CAP: 'GAS_LIMIT_EXCEEDS_POLICY_CAP',
  SENDER_ALLOWANCE_INSUFFICIENT: 'SENDER_ALLOWANCE_INSUFFICIENT',
  CHALLENGE_BUDGET_INSUFFICIENT: 'CHALLENGE_BUDGET_INSUFFICIENT',
  TARGET_WOULD_REVERT: 'TARGET_WOULD_REVERT',
  SIMULATION_FAILED: 'SIMULATION_FAILED',
});

const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
]);

const faucetIface = new ethers.Interface([
  'function allowanceOf(address user) view returns (uint256 remainingWei, uint256 periodId)',
]);

const challengeIface = new ethers.Interface([
  'function remainingBudgetWei(address account) view returns (uint256)',
]);

const GAS_DEFAULTS = Object.freeze({
  defaultMaxFeeGwei: '1',
  defaultTipGwei: '0',
  estimateBufferBps: 12000, // +20%
  fallbackGasLimit: '150000',
});

// ---------------------------------------------------------------------------
// Small pure helpers (unit-testable through the guard's public behavior).
// ---------------------------------------------------------------------------

function scrubDetail(err) {
  const raw = String(err?.shortMessage || err?.message || err);
  // Never leak 32-byte hex blobs (private-key-shaped) into reports.
  return raw.replace(/(?:0x)?[0-9a-fA-F]{64,}/g, '[REDACTED_HEX]').slice(0, 240);
}

function isNetworkLikeError(err) {
  const code = String(err?.code ?? '');
  if (
    [
      'TIMEOUT',
      'NETWORK_ERROR',
      'SERVER_ERROR',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ECONNRESET',
      'EPIPE',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(code)
  ) {
    return true;
  }
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econnrefused') ||
    msg.includes('socket hang up')
  );
}

function isRevertLikeError(err) {
  const code = String(err?.code ?? '');
  if (code === 'CALL_EXCEPTION' || code === 'UNPREDICTABLE_GAS_LIMIT') return true;
  if (err?.data !== undefined && err?.data !== null) return true;
  const msg = String(err?.shortMessage || err?.message || '').toLowerCase();
  return msg.includes('revert') || msg.includes('execution reverted');
}

/** Accepts bigint | integer number | decimal string | 0x hex string. */
function toBigInt(value, field) {
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') {
      if (!Number.isInteger(value)) throw new Error('not an integer');
      return BigInt(value);
    }
    if (typeof value === 'string') {
      const s = value.trim();
      if (s === '') throw new Error('empty string');
      return BigInt(s);
    }
  } catch {
    // fall through to the uniform error below
  }
  throw new TypeError(
    `${field} must be a non-negative integer (bigint, integer number, decimal or 0x hex string).`
  );
}

function checkedAddress(value, field) {
  try {
    return ethers.getAddress(value);
  } catch {
    throw new TypeError(`${field} must be a valid 20-byte Ethereum address, got: ${String(value)}`);
  }
}

function checkedHexData(value, field) {
  if (typeof value !== 'string' || !ethers.isHexString(value)) {
    throw new TypeError(`${field} must be a 0x-prefixed hex string, got: ${String(value)}`);
  }
  return value.toLowerCase();
}

export class SponsoredPreflightGuard {
  constructor(rpc, config, options = {}) {
    if (!rpc || typeof rpc.call !== 'function') {
      throw new TypeError(
        'rpc must expose an async call(method, params) function (see lib/env_and_rpc.mjs createAtlanticRpc).'
      );
    }
    if (!config || typeof config !== 'object') {
      throw new TypeError('config is required (see config.atlantic.json).');
    }

    let chainId;
    try {
      chainId = toBigInt(config.network?.chainId, 'config.network.chainId');
    } catch {
      throw new TypeError('config.network.chainId must be a positive integer (688689 on Atlantic).');
    }
    if (chainId <= 0n) {
      throw new RangeError('config.network.chainId must be a positive integer (688689 on Atlantic).');
    }
    if (!config.contracts || typeof config.contracts !== 'object') {
      throw new TypeError('config.contracts is required.');
    }
    const sponsorRegistry = checkedAddress(
      config.contracts.sponsorRegistry,
      'config.contracts.sponsorRegistry'
    );
    const faucetSponsor = config.contracts.faucetSponsor
      ? checkedAddress(config.contracts.faucetSponsor, 'config.contracts.faucetSponsor')
      : null;
    const targetedSponsor = config.contracts.targetedSponsor
      ? checkedAddress(config.contracts.targetedSponsor, 'config.contracts.targetedSponsor')
      : null;
    const challengeSponsor = config.contracts.challengeSponsor
      ? checkedAddress(config.contracts.challengeSponsor, 'config.contracts.challengeSponsor')
      : null;

    const minPoolWatermarkWei = toBigInt(
      options.minPoolWatermarkWei ?? ethers.parseEther('0.5'),
      'options.minPoolWatermarkWei'
    );
    if (minPoolWatermarkWei < 0n) {
      throw new RangeError('options.minPoolWatermarkWei must be >= 0.');
    }
    const maxAllowedGasLimit = toBigInt(
      options.maxAllowedGasLimit ?? 500_000n,
      'options.maxAllowedGasLimit'
    );
    if (maxAllowedGasLimit <= 0n) {
      throw new RangeError('options.maxAllowedGasLimit must be > 0.');
    }
    const pendingCap = toBigInt(
      options.maxPendingInFlight ??
        config.network?.publicRpcLimits?.maxPendingTxPerAccount ??
        64,
      'options.maxPendingInFlight'
    );
    if (pendingCap <= 0n) {
      throw new RangeError('options.maxPendingInFlight must be > 0.');
    }

    this.rpc = rpc;
    this.faucetSponsor = faucetSponsor;
    this.targetedSponsor = targetedSponsor;
    this.challengeSponsor = challengeSponsor;
    this.config = {
      ...config,
      network: { ...(config.network ?? {}), chainId },
      contracts: {
        ...(config.contracts ?? {}),
        sponsorRegistry,
        faucetSponsor,
        targetedSponsor,
        challengeSponsor,
      },
      gas: { ...GAS_DEFAULTS, ...(config.gas ?? {}) },
    };
    this.minPoolWatermarkWei = minPoolWatermarkWei;
    this.maxAllowedGasLimit = maxAllowedGasLimit;
    this.pendingCap = pendingCap;
    this.checkAllowance = options.checkAllowance ?? true;
    // A funded account with nonce 0 exists on-chain (README: "Receiving faucet
    // funds creates the account, even at nonce zero"), so it is usable — but
    // it is flagged FUNDED_UNCONFIRMED so callers can prefer the activation
    // self-transfer first. Set to false to hard-require a confirmed nonce.
    this.allowUnconfirmedSender = options.allowUnconfirmedSender ?? true;
  }

  // -- input normalization -------------------------------------------------

  #normalizeSender(sender) {
    const raw = typeof sender === 'string' ? sender : sender?.address;
    if (typeof raw !== 'string') {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_SENDER,
          remediation: 'Pass a sender address string or a wallet-like object with an .address field.',
          detail: `Got sender of type ${typeof sender}.`,
        },
      };
    }
    try {
      return { ok: true, address: ethers.getAddress(raw) };
    } catch {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_SENDER,
          remediation: 'Pass a valid 20-byte sender address.',
          detail: `Invalid sender address: ${String(raw)}.`,
        },
      };
    }
  }

  #normalizeTxRequest(txRequest) {
    if (!txRequest || typeof txRequest !== 'object') {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_TARGET,
          remediation: 'Pass a txRequest object { payer, to, data?, value?, payerData?, gasLimit? }.',
          detail: 'txRequest must be an object.',
        },
      };
    }
    let payer;
    try {
      payer = checkedAddress(txRequest.payer, 'txRequest.payer');
    } catch {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_PAYER,
          remediation: 'Set txRequest.payer to a sponsor contract address (never the zero address).',
          detail: `Invalid payer address: ${String(txRequest.payer)}.`,
        },
      };
    }
    if (payer === ethers.ZeroAddress) {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_PAYER,
          remediation: 'Set txRequest.payer to a sponsor contract address (never the zero address).',
          detail: 'payer must not be the zero address.',
        },
      };
    }
    let to;
    try {
      to = checkedAddress(txRequest.to, 'txRequest.to');
    } catch {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_TARGET,
          remediation: 'Set txRequest.to to the target contract address (this guard covers sponsored calls, not sponsored deployments).',
          detail: `Invalid target address: ${String(txRequest.to)}.`,
        },
      };
    }
    let data;
    try {
      data = checkedHexData(txRequest.data ?? '0x', 'txRequest.data');
    } catch {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_CALLDATA,
          remediation: 'Set txRequest.data to a 0x-prefixed hex string (use 0x for no calldata).',
          detail: `Invalid calldata: ${String(txRequest.data)}.`,
        },
      };
    }
    let value;
    try {
      value = toBigInt(txRequest.value ?? 0n, 'txRequest.value');
    } catch {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_VALUE,
          remediation: 'Set txRequest.value to a non-negative integer (bigint, number, decimal or 0x hex string).',
          detail: `Invalid value: ${String(txRequest.value)}.`,
        },
      };
    }
    if (value < 0n) {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_VALUE,
          remediation: 'Set txRequest.value to a non-negative integer.',
          detail: `value must be >= 0, got ${value}.`,
        },
      };
    }
    let payerData;
    try {
      payerData = checkedHexData(txRequest.payerData ?? '0x', 'txRequest.payerData');
    } catch {
      return {
        ok: false,
        error: {
          reason: REASONS.INVALID_PAYER_DATA,
          remediation: 'Set txRequest.payerData to a 0x-prefixed hex string (use 0x for empty).',
          detail: `Invalid payerData: ${String(txRequest.payerData)}.`,
        },
      };
    }
    let explicitGasLimit = null;
    if (txRequest.gasLimit !== undefined && txRequest.gasLimit !== null) {
      try {
        explicitGasLimit = toBigInt(txRequest.gasLimit, 'txRequest.gasLimit');
      } catch {
        return {
          ok: false,
          error: {
            reason: REASONS.INVALID_GAS_LIMIT,
            remediation: 'Set txRequest.gasLimit to a positive integer, or omit it to use the +20% estimate.',
            detail: `Invalid gasLimit: ${String(txRequest.gasLimit)}.`,
          },
        };
      }
      if (explicitGasLimit <= 0n) {
        return {
          ok: false,
          error: {
            reason: REASONS.INVALID_GAS_LIMIT,
            remediation: 'Set txRequest.gasLimit to a positive integer, or omit it to use the +20% estimate.',
            detail: `gasLimit must be > 0, got ${explicitGasLimit}.`,
          },
        };
      }
    }
    return { ok: true, tx: { payer, to, data, value, payerData, explicitGasLimit } };
  }

  // -- private check helpers ----------------------------------------------

  async #simulate(senderAddress, { to, data, value, gasLimit, maxFeePerGas, maxPriorityFeePerGas, payer, payerData }) {
    try {
      await this.rpc.call('eth_call', [
        {
          from: senderAddress,
          to,
          data,
          value: ethers.toQuantity(value),
          gas: ethers.toQuantity(gasLimit),
          maxFeePerGas: ethers.toQuantity(maxFeePerGas),
          maxPriorityFeePerGas: ethers.toQuantity(maxPriorityFeePerGas),
          payer,
          payerData,
        },
        'latest',
      ]);
      return { ok: true, reverted: false };
    } catch (err) {
      if (isRevertLikeError(err)) {
        return { ok: false, reverted: true, detail: scrubDetail(err) };
      }
      return {
        ok: false,
        reverted: false,
        rpcError: true,
        retryable: isNetworkLikeError(err),
        detail: scrubDetail(err),
      };
    }
  }

  #rejection(checks, error) {
    return { approved: false, checks, ...error };
  }

  // -- public API ----------------------------------------------------------

  /**
   * Runs every pre-broadcast check WITHOUT signing. Safe to call in
   * dry-run / demo flows: no private key is needed, only a sender address.
   */
  async validate(sender, txRequest) {
    const checks = {};

    const senderNorm = this.#normalizeSender(sender);
    if (!senderNorm.ok) return this.#rejection(checks, senderNorm.error);
    const senderAddress = senderNorm.address;

    const txNorm = this.#normalizeTxRequest(txRequest);
    if (!txNorm.ok) return this.#rejection(checks, txNorm.error);
    const { payer, to, data, value, payerData, explicitGasLimit } = txNorm.tx;
    checks.tx = { payer, to, data, value, payerData, explicitGasLimit };

    // 1. Sender activation + pending-transaction cap.
    let latestNonce;
    let pendingNonce;
    let balanceWei;
    try {
      const [latestHex, pendingHex, balanceHex] = await Promise.all([
        this.rpc.call('eth_getTransactionCount', [senderAddress, 'latest']),
        this.rpc.call('eth_getTransactionCount', [senderAddress, 'pending']),
        this.rpc.call('eth_getBalance', [senderAddress, 'latest']),
      ]);
      latestNonce = BigInt(latestHex);
      pendingNonce = BigInt(pendingHex);
      balanceWei = BigInt(balanceHex);
    } catch (err) {
      return this.#rejection(checks, {
        reason: REASONS.ACTIVATION_CHECK_FAILED,
        remediation: 'Retry the check — the RPC endpoint could not be reached or returned an invalid response.',
        retryable: isNetworkLikeError(err),
        detail: scrubDetail(err),
      });
    }
    const inFlight = pendingNonce - latestNonce;
    if (inFlight >= this.pendingCap) {
      return this.#rejection(checks, {
        reason: REASONS.SENDER_PENDING_CAP_REACHED,
        remediation: `Wait for ${inFlight} pending transaction(s) to confirm before signing another (cap: ${this.pendingCap} per sender).`,
        detail: `pendingNonce=${pendingNonce} latestNonce=${latestNonce} inFlight=${inFlight}.`,
      });
    }
    let activationStatus;
    if (latestNonce > 0n) {
      activationStatus = 'ACTIVATED';
    } else if (balanceWei > 0n) {
      activationStatus = 'FUNDED_UNCONFIRMED';
      if (!this.allowUnconfirmedSender) {
        return this.#rejection(checks, {
          reason: REASONS.SENDER_NOT_YET_CONFIRMED,
          remediation: 'Run the one-time activation self-transfer first (./lab activate --broadcast), then retry.',
          detail: 'Sender is funded but has no confirmed nonce yet.',
        });
      }
    } else {
      return this.#rejection(checks, {
        reason: REASONS.SENDER_NOT_ACTIVATED,
        remediation: 'Fund the sender from the Atlantic faucet to create the account, then run the activation self-transfer.',
        detail: 'Sender has nonce 0 and balance 0.',
      });
    }
    checks.activation = {
      status: activationStatus,
      latestNonce,
      pendingNonce,
      inFlight,
      balanceWei,
      balancePros: ethers.formatEther(balanceWei),
    };

    // 2. SponsorRegistry pool watermark (fail-closed on read errors).
    let poolBalanceWei;
    try {
      const raw = await this.rpc.call('eth_call', [
        {
          to: this.config.contracts.sponsorRegistry,
          data: registryIface.encodeFunctionData('lockedBalanceOf', [payer]),
        },
        'latest',
      ]);
      if (typeof raw !== 'string' || raw.length < 66) {
        throw new Error(`Malformed lockedBalanceOf response: ${String(raw).slice(0, 80)}`);
      }
      poolBalanceWei = BigInt(raw);
    } catch (err) {
      return this.#rejection(checks, {
        reason: REASONS.SPONSOR_POOL_CHECK_FAILED,
        remediation: 'Retry the check — the SponsorRegistry pool balance could not be read. Do not sign while the payer pool state is unknown.',
        retryable: isNetworkLikeError(err),
        detail: scrubDetail(err),
      });
    }
    checks.pool = {
      balanceWei: poolBalanceWei,
      balancePros: ethers.formatEther(poolBalanceWei),
      watermarkWei: this.minPoolWatermarkWei,
      watermarkPros: ethers.formatEther(this.minPoolWatermarkWei),
    };
    if (poolBalanceWei < this.minPoolWatermarkWei) {
      return this.#rejection(checks, {
        reason: REASONS.SPONSOR_POOL_BELOW_WATERMARK,
        remediation: 'Top up the payer pool (lock PROS into SponsorRegistry) or choose a different payer, then retry.',
        detail: `Pool holds ${ethers.formatEther(poolBalanceWei)} PROS, below the ${ethers.formatEther(this.minPoolWatermarkWei)} PROS watermark.`,
      });
    }

    // 3. Gas sizing. An estimation failure is disambiguated with a direct
    //    simulation instead of being treated as a generic error: a reverting
    //    target must be caught here, before any quota is committed.
    const preview = { from: senderAddress, to, data, value, payer, payerData };
    let gasPlan;
    try {
      gasPlan = await sizeSponsoredGas(this.rpc, preview, this.config, explicitGasLimit);
    } catch (err) {
      return this.#rejection(checks, {
        reason: REASONS.GAS_SIZING_FAILED,
        remediation: 'Retry the check — gas sizing could not read the network fee state.',
        retryable: isNetworkLikeError(err),
        detail: scrubDetail(err),
      });
    }
    let estimationFallback = gasPlan.estimatedGas === null;
    let simulation = null;
    if (gasPlan.estimationError) {
      simulation = await this.#simulate(senderAddress, {
        to,
        data,
        value,
        gasLimit: gasPlan.gasLimit,
        maxFeePerGas: gasPlan.maxFeePerGas,
        maxPriorityFeePerGas: gasPlan.maxPriorityFeePerGas,
        payer,
        payerData,
      });
      if (simulation.reverted) {
        checks.gas = this.#gasCheck(gasPlan, true);
        checks.simulation = { ran: true, reverted: true };
        // A sponsor decline surfaces as a revert here too: a sender with
        // no ChallengeSponsor budget (wallet C on-chain) has its
        // estimation AND simulation revert because willPay declines. Check
        // the budget before blaming the target, so the reason points at
        // the real fix (a grant) instead of the calldata.
        const isChallengePayer =
          this.challengeSponsor !== null &&
          payer.toLowerCase() === this.challengeSponsor.toLowerCase();
        if (isChallengePayer) {
          try {
            const raw = await this.rpc.call('eth_call', [
              { to: payer, data: challengeIface.encodeFunctionData('remainingBudgetWei', [senderAddress]) },
              'latest',
            ]);
            const [remainingWei] = challengeIface.decodeFunctionResult('remainingBudgetWei', raw);
            checks.challengeBudget = {
              checked: true,
              remainingWei,
              remainingPros: ethers.formatEther(remainingWei),
              upfrontReserveWei: gasPlan.upfrontReserveWei,
              upfrontReservePros: gasPlan.upfrontReservePros,
            };
            if (remainingWei < gasPlan.upfrontReserveWei) {
              return this.#rejection(checks, {
                reason: REASONS.CHALLENGE_BUDGET_INSUFFICIENT,
                remediation:
                  'Ask the organizer for a budget grant on ChallengeSponsor, or reduce the upfront reserve — e.g. a smaller gasLimit or lower maxFeePerGas.',
                detail: `Upfront reserve ${gasPlan.upfrontReservePros} PROS exceeds the remaining ChallengeSponsor budget ${ethers.formatEther(remainingWei)} PROS (estimation reverted because willPay declines).`,
              });
            }
          } catch {
            // Budget unreadable: fall through to the revert reason below.
            checks.challengeBudget = {
              checked: false,
              reason: 'CHECK_FAILED',
              warning: 'remainingBudgetWei could not be read during revert disambiguation.',
            };
          }
        }
        return this.#rejection(checks, {
          reason: REASONS.TARGET_WOULD_REVERT,
          remediation: 'Fix the target call (inputs, target address, or calldata) — the call reverts on simulation, so broadcasting would burn quota and payer gas for nothing.',
          savedQuotaBurn: true,
          detail: simulation.detail,
        });
      }
      if (simulation.rpcError) {
        checks.gas = this.#gasCheck(gasPlan, true);
        return this.#rejection(checks, {
          reason: REASONS.SIMULATION_FAILED,
          remediation: 'Retry the check — the target simulation could not run.',
          retryable: simulation.retryable,
          detail: simulation.detail,
        });
      }
      // Estimation failed but the call itself simulates fine: proceed on the
      // fallback gas limit (the kit's documented behaviour for calls whose
      // estimation reverts), flagged so the caller can see it.
      estimationFallback = true;
    }
    checks.gas = this.#gasCheck(gasPlan, estimationFallback);

    // 4. Policy gas cap (applies to the estimated limit AND explicit overrides).
    if (gasPlan.gasLimit > this.maxAllowedGasLimit) {
      return this.#rejection(checks, {
        reason: REASONS.GAS_LIMIT_EXCEEDS_POLICY_CAP,
        remediation: `Reduce the call cost or raise maxAllowedGasLimit (current cap: ${this.maxAllowedGasLimit}). A huge gasLimit silently burns extra quota inside willPay.`,
        detail: `Computed gasLimit ${gasPlan.gasLimit} exceeds the ${this.maxAllowedGasLimit} cap.`,
        computedGasLimit: gasPlan.gasLimit,
      });
    }

    // 5. Sender allowance (FaucetSponsor payers only). The upfront reserve
    //    is what willPay checks, so it must fit the remaining allowance.
    const isFaucetPayer =
      this.faucetSponsor !== null && payer.toLowerCase() === this.faucetSponsor.toLowerCase();
    if (this.checkAllowance && isFaucetPayer) {
      try {
        const raw = await this.rpc.call('eth_call', [
          { to: payer, data: faucetIface.encodeFunctionData('allowanceOf', [senderAddress]) },
          'latest',
        ]);
        const [remainingWei, periodId] = faucetIface.decodeFunctionResult('allowanceOf', raw);
        checks.allowance = {
          checked: true,
          remainingWei,
          remainingPros: ethers.formatEther(remainingWei),
          periodId,
          upfrontReserveWei: gasPlan.upfrontReserveWei,
          upfrontReservePros: gasPlan.upfrontReservePros,
        };
        if (remainingWei < gasPlan.upfrontReserveWei) {
          return this.#rejection(checks, {
            reason: REASONS.SENDER_ALLOWANCE_INSUFFICIENT,
            remediation: `Wait for the next allowance period (current period ${periodId}) or reduce the upfront reserve — e.g. a smaller gasLimit or lower maxFeePerGas.`,
            detail: `Upfront reserve ${gasPlan.upfrontReservePros} PROS exceeds the remaining allowance ${ethers.formatEther(remainingWei)} PROS (period ${periodId}).`,
          });
        }
      } catch (err) {
        // Fail-OPEN with a warning: the allowance is an optional diagnostic
        // (same pattern as the kit's forensics snapshots). A definitive
        // shortfall above is still a hard rejection; an unreadable allowance
        // must not block an otherwise valid request.
        checks.allowance = {
          checked: false,
          reason: 'CHECK_FAILED',
          warning: 'allowanceOf could not be read; proceeding without allowance verification.',
          detail: scrubDetail(err),
        };
      }
    } else {
      checks.allowance = {
        checked: false,
        reason: isFaucetPayer ? 'ALLOWANCE_CHECK_DISABLED' : 'PAYER_NOT_FAUCET_SPONSOR',
      };
    }

    // 5b. ChallengeSponsor budget (ChallengeSponsor payers only). The
    //    upfront reserve is what willPay checks, so it must fit the
    //    sender's remaining budget (`remainingBudgetWei`). Proven on-chain
    //    in Kata 01: wallet C holds zero budget on ChallengeSponsor and
    //    its run(1) was DECLINED (C paid its own gas), while A (0.02 PROS)
    //    and B (0.01 PROS) were approved. A read failure is fail-OPEN with
    //    a warning, mirroring the allowance check above.
    const isChallengePayer =
      this.challengeSponsor !== null && payer.toLowerCase() === this.challengeSponsor.toLowerCase();
    if (this.checkAllowance && isChallengePayer) {
      try {
        const raw = await this.rpc.call('eth_call', [
          { to: payer, data: challengeIface.encodeFunctionData('remainingBudgetWei', [senderAddress]) },
          'latest',
        ]);
        const [remainingWei] = challengeIface.decodeFunctionResult('remainingBudgetWei', raw);
        checks.challengeBudget = {
          checked: true,
          remainingWei,
          remainingPros: ethers.formatEther(remainingWei),
          upfrontReserveWei: gasPlan.upfrontReserveWei,
          upfrontReservePros: gasPlan.upfrontReservePros,
        };
        if (remainingWei < gasPlan.upfrontReserveWei) {
          return this.#rejection(checks, {
            reason: REASONS.CHALLENGE_BUDGET_INSUFFICIENT,
            remediation:
              'Ask the organizer for a budget grant on ChallengeSponsor, or reduce the upfront reserve — e.g. a smaller gasLimit or lower maxFeePerGas.',
            detail: `Upfront reserve ${gasPlan.upfrontReservePros} PROS exceeds the remaining ChallengeSponsor budget ${ethers.formatEther(remainingWei)} PROS.`,
          });
        }
      } catch (err) {
        checks.challengeBudget = {
          checked: false,
          reason: 'CHECK_FAILED',
          warning: 'remainingBudgetWei could not be read; proceeding without budget verification.',
          detail: scrubDetail(err),
        };
      }
    } else {
      checks.challengeBudget = {
        checked: false,
        reason: isChallengePayer ? 'BUDGET_CHECK_DISABLED' : 'PAYER_NOT_CHALLENGE_SPONSOR',
      };
    }

    // 6. Target simulation with the exact fee caps that will be signed
    //    (skipped only if it already ran during estimation disambiguation).
    if (!simulation) {
      simulation = await this.#simulate(senderAddress, {
        to,
        data,
        value,
        gasLimit: gasPlan.gasLimit,
        maxFeePerGas: gasPlan.maxFeePerGas,
        maxPriorityFeePerGas: gasPlan.maxPriorityFeePerGas,
        payer,
        payerData,
      });
    }
    if (simulation.reverted) {
      checks.simulation = { ran: true, reverted: true };
      return this.#rejection(checks, {
        reason: REASONS.TARGET_WOULD_REVERT,
        remediation: 'Fix the target call (inputs, target address, or calldata) — the call reverts on simulation, so broadcasting would burn quota and payer gas for nothing.',
        savedQuotaBurn: true,
        detail: simulation.detail,
      });
    }
    if (simulation.rpcError) {
      return this.#rejection(checks, {
        reason: REASONS.SIMULATION_FAILED,
        remediation: 'Retry the check — the target simulation could not run.',
        retryable: simulation.retryable,
        detail: simulation.detail,
      });
    }
    checks.simulation = { ran: true, reverted: false };

    return { approved: true, checks, gasPlan };
  }

  #gasCheck(gasPlan, estimationFallback) {
    return {
      estimatedGas: gasPlan.estimatedGas,
      gasLimit: gasPlan.gasLimit,
      maxFeePerGas: gasPlan.maxFeePerGas,
      maxPriorityFeePerGas: gasPlan.maxPriorityFeePerGas,
      upfrontReserveWei: gasPlan.upfrontReserveWei,
      upfrontReservePros: gasPlan.upfrontReservePros,
      estimationFallback,
    };
  }

  /**
   * Runs every check, then offline-signs the 0x53 envelope. Nothing is
   * broadcast here — the caller decides when (and whether) to submit
   * `signed.raw` via `eth_sendRawTransaction`.
   */
  async validateAndSign(senderWallet, txRequest) {
    if (
      !senderWallet ||
      typeof senderWallet.address !== 'string' ||
      !senderWallet.signingKey ||
      typeof senderWallet.signingKey.sign !== 'function'
    ) {
      return {
        approved: false,
        checks: {},
        reason: REASONS.WALLET_CANNOT_SIGN,
        remediation: 'Pass an ethers Wallet (with a signing key) as senderWallet.',
        detail: 'senderWallet has no usable signing key.',
      };
    }
    const result = await this.validate(senderWallet.address, txRequest);
    if (!result.approved) return result;

    const signed = signSponsoredTransaction(senderWallet, {
      chainId: BigInt(this.config.network.chainId),
      nonce: result.checks.activation.pendingNonce,
      maxPriorityFeePerGas: result.gasPlan.maxPriorityFeePerGas,
      maxFeePerGas: result.gasPlan.maxFeePerGas,
      gasLimit: result.gasPlan.gasLimit,
      to: result.checks.tx.to,
      value: result.checks.tx.value,
      data: result.checks.tx.data,
      payer: result.checks.tx.payer,
      payerData: result.checks.tx.payerData,
    });
    return { ...result, signed };
  }
}

export default SponsoredPreflightGuard;
