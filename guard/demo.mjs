#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Track 02 — Preflight Guard live demo (VALIDATE ONLY).
 *
 * Runs the hardened SponsoredPreflightGuard against the live Pharos Atlantic
 * RPC WITHOUT signing and WITHOUT broadcasting: no private key is needed or
 * read, only public addresses. Safe to run any time.
 *
 * Usage:
 *   node guard/demo.mjs --sender 0x... [--payer faucet|targeted|0x...]
 *                       [--to 0x...] [--data 0x...] [--value 0]
 *                       [--rpc-url https://...] [--watermark 0.5]
 *                       [--gas-cap 500000]
 *
 * Defaults: payer = faucet sponsor, to = faucet sponsor,
 * data = 0x06040618 (FaucetSponsor.currentPeriod(), a zero-value read-only
 * call — the same safe target the Step 1 warmup used).
 * Exit code 0 = approved, 1 = rejected (see the JSON "reason"), 2 = usage error.
 */
import { ethers } from 'ethers';
import { SponsoredPreflightGuard } from './preflight_guard.mjs';
import { createAtlanticRpc, loadKitConfig } from './lib/env_and_rpc.mjs';

const CURRENT_PERIOD_SELECTOR = '0x06040618'; // FaucetSponsor.currentPeriod()

function toJson(value) {
  return JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for --${key}.`);
    flags[key] = next;
    i += 1;
  }
  return flags;
}

async function main() {
  let flags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(JSON.stringify({ approved: false, reason: 'USAGE_ERROR', detail: err.message }, null, 2));
    process.exitCode = 2;
    return;
  }

  if (!flags.sender) {
    console.error(
      JSON.stringify(
        { approved: false, reason: 'USAGE_ERROR', detail: 'Missing required --sender 0x... (public address only, no private key).' },
        null,
        2
      )
    );
    process.exitCode = 2;
    return;
  }

  const config = await loadKitConfig();
  if (flags['rpc-url']) config.rpcUrl = flags['rpc-url'];
  const rpc = createAtlanticRpc(config);
  try {
    const payerRaw = (flags.payer || 'faucet').toLowerCase();
    const payer =
      payerRaw === 'faucet'
        ? config.contracts.faucetSponsor
        : payerRaw === 'targeted'
          ? config.contracts.targetedSponsor
          : payerRaw;
    const guard = new SponsoredPreflightGuard(rpc, config, {
      minPoolWatermarkWei:
        flags.watermark !== undefined ? ethers.parseEther(flags.watermark) : undefined,
      maxAllowedGasLimit: flags['gas-cap'] !== undefined ? BigInt(flags['gas-cap']) : undefined,
    });
    const result = await guard.validate(flags.sender, {
      payer,
      to: flags.to || config.contracts.faucetSponsor,
      data: flags.data || CURRENT_PERIOD_SELECTOR,
      value: flags.value !== undefined ? BigInt(flags.value) : 0n,
      payerData: '0x',
    });
    console.log(toJson(result));
    process.exitCode = result.approved ? 0 : 1;
  } catch (err) {
    // Constructor / programmer errors land here as a readable JSON error,
    // never as a raw stack trace.
    console.error(
      JSON.stringify(
        { approved: false, reason: 'DEMO_ERROR', detail: String(err?.message || err).slice(0, 240) },
        null,
        2
      )
    );
    process.exitCode = 2;
  } finally {
    rpc.destroy();
  }
}

main();
