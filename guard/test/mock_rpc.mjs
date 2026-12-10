// Offline mock JSON-RPC for the hardened guard's unit tests.
// NEVER talks to the real Atlantic RPC: every method is scripted here.
// Only public addresses are used; the wallet is a fresh random throwaway
// created per test run and never funded or broadcast anywhere.
import { ethers } from 'ethers';

export const ADDRS = Object.freeze({
  faucet: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
  targeted: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
  challenge: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
  registry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  target: '0x1111111111111111111111111111111111111111',
});

const appIface = new ethers.Interface(['function run(uint256 input)']);
export const SUCCESS_DATA = appIface.encodeFunctionData('run', [1n]);
export const REVERT_DATA = appIface.encodeFunctionData('run', [0n]);
export const CURRENT_PERIOD_DATA = '0x06040618'; // FaucetSponsor.currentPeriod()

export const LOCKED_BALANCE_OF_SELECTOR = ethers.id('lockedBalanceOf(address)').slice(0, 10);
export const ALLOWANCE_OF_SELECTOR = ethers.id('allowanceOf(address)').slice(0, 10);
export const REMAINING_BUDGET_SELECTOR = ethers.id('remainingBudgetWei(address)').slice(0, 10);

export function makeConfig() {
  return {
    network: {
      name: 'Pharos Atlantic Testnet',
      chainId: 688689,
      nativeSymbol: 'PROS',
      explorerUrl: 'https://atlantic.pharosscan.xyz',
      publicRpcLimits: { maxPendingTxPerAccount: 64 },
    },
    contracts: {
      faucetSponsor: ADDRS.faucet,
      targetedSponsor: ADDRS.targeted,
      challengeSponsor: ADDRS.challenge,
      sponsorRegistry: ADDRS.registry,
      referenceApp: ADDRS.target,
    },
    gas: {
      estimateBufferBps: 12000,
      fallbackGasLimit: '150000',
      defaultMaxFeeGwei: '1',
      defaultTipGwei: '0',
      receiptTimeoutSeconds: 90,
    },
  };
}

export function makeWallet() {
  return ethers.Wallet.createRandom();
}

export function validTx(overrides = {}) {
  return {
    payer: ADDRS.faucet,
    to: ADDRS.target,
    data: SUCCESS_DATA,
    value: 0n,
    payerData: '0x',
    ...overrides,
  };
}

function revertError(message = 'execution reverted') {
  const err = new Error(message);
  err.code = 'CALL_EXCEPTION';
  return err;
}

function networkError(message = 'fetch failed') {
  const err = new Error(message);
  err.code = 'NETWORK_ERROR';
  return err;
}

/**
 * Scripted RPC. Scenario knobs (all optional, defaults = happy path):
 *   latestNonce, pendingNonce, balanceWei,
 *   poolBalanceWei, malformedPool (eth_call returns '0x' for lockedBalanceOf),
 *   allowanceRemainingWei, periodId, allowanceError (allowanceOf throws),
 *   challengeBudgetRemainingWei, challengeBudgetError (remainingBudgetWei throws),
 *   estimatedGas, estimateError ('revert' | 'rpc' | null),
 *   simError ('revert' | 'rpc' | null), simErrorOnData (revert only for this calldata),
 *   failMethod (throw TIMEOUT on every call of this method),
 *   baseFeePerGas, gasPrice (default 1 gwei each).
 */
export class MockRpc {
  constructor(scenario = {}) {
    this.s = {
      latestNonce: 1n,
      pendingNonce: 1n,
      balanceWei: ethers.parseEther('0.002'),
      poolBalanceWei: ethers.parseEther('999'),
      malformedPool: false,
      allowanceRemainingWei: ethers.parseEther('0.01'),
      periodId: 20796n,
      allowanceError: false,
      challengeBudgetRemainingWei: ethers.parseEther('0.02'),
      challengeBudgetError: false,
      estimatedGas: 60000n,
      estimateError: null,
      simError: null,
      simErrorOnData: null,
      failMethod: null,
      baseFeePerGas: 1_000_000_000n,
      gasPrice: 1_000_000_000n,
      ...scenario,
    };
    this.calls = [];
  }

  async call(method, params = []) {
    this.calls.push({ method, params });
    if (this.s.failMethod === method) {
      throw Object.assign(new Error(`mock RPC failure on ${method}`), { code: 'TIMEOUT' });
    }
    switch (method) {
      case 'eth_getTransactionCount': {
        const tag = params[1];
        return ethers.toQuantity(tag === 'pending' ? this.s.pendingNonce : this.s.latestNonce);
      }
      case 'eth_getBalance':
        return ethers.toQuantity(this.s.balanceWei);
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: ethers.toQuantity(this.s.baseFeePerGas) };
      case 'eth_gasPrice':
        return ethers.toQuantity(this.s.gasPrice);
      case 'eth_estimateGas': {
        if (this.s.estimateError === 'revert') throw revertError('execution reverted: invalid input');
        if (this.s.estimateError === 'rpc') throw networkError();
        return ethers.toQuantity(this.s.estimatedGas);
      }
      case 'eth_call': {
        const tx = params[0] || {};
        const data = String(tx.data || '0x').toLowerCase();
        if (data.startsWith(LOCKED_BALANCE_OF_SELECTOR)) {
          if (this.s.malformedPool) return '0x';
          // NOTE: ethers.toQuantity can return an odd-length hex string,
          // which zeroPadValue/getBytes reject — encode via the ABI coder.
          return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [this.s.poolBalanceWei]);
        }
        if (data.startsWith(ALLOWANCE_OF_SELECTOR)) {
          if (this.s.allowanceError) {
            throw Object.assign(new Error('mock allowance read failure'), { code: 'SERVER_ERROR' });
          }
          return ethers.AbiCoder.defaultAbiCoder().encode(
            ['uint256', 'uint256'],
            [this.s.allowanceRemainingWei, this.s.periodId]
          );
        }
        if (data.startsWith(REMAINING_BUDGET_SELECTOR)) {
          if (this.s.challengeBudgetError) {
            throw Object.assign(new Error('mock budget read failure'), { code: 'SERVER_ERROR' });
          }
          return ethers.AbiCoder.defaultAbiCoder().encode(
            ['uint256'],
            [this.s.challengeBudgetRemainingWei]
          );
        }
        // Target simulation call.
        if (this.s.simError === 'revert') {
          if (!this.s.simErrorOnData || data === this.s.simErrorOnData.toLowerCase()) {
            throw revertError('execution reverted: invalid input');
          }
        }
        if (this.s.simError === 'rpc') throw networkError();
        return '0x';
      }
      default:
        throw new Error(`MockRpc: unhandled method ${method}`);
    }
  }
}
