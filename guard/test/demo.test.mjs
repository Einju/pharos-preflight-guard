// Tests for guard/demo.mjs against a LOCAL stub JSON-RPC server.
// Still fully offline: the stub runs on 127.0.0.1 and answers the exact
// methods the guard needs. No real Atlantic RPC is ever contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const DEMO_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'demo.mjs');
const SENDER = ethers.Wallet.createRandom().address;

const LOCKED_SELECTOR = ethers.id('lockedBalanceOf(address)').slice(0, 10);
const ALLOWANCE_SELECTOR = ethers.id('allowanceOf(address)').slice(0, 10);

function stubHandler(req, res) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const reply = (result) => ({ jsonrpc: '2.0', id: payload.id ?? 1, result });
    let result;
    switch (payload.method) {
      case 'eth_chainId':
        result = '0xa8231'; // 688689
        break;
      case 'eth_getTransactionCount':
        result = '0x1';
        break;
      case 'eth_getBalance':
        result = ethers.toQuantity(ethers.parseEther('0.002'));
        break;
      case 'eth_getBlockByNumber':
        result = { baseFeePerGas: '0x3b9aca00' };
        break;
      case 'eth_gasPrice':
        result = '0x3b9aca00';
        break;
      case 'eth_estimateGas':
        result = '0xea60'; // 60000
        break;
      case 'eth_call': {
        const data = String(payload.params?.[0]?.data || '0x').toLowerCase();
        if (data.startsWith(LOCKED_SELECTOR)) {
          // NOTE: ethers.toQuantity can return an odd-length hex string,
          // which zeroPadValue/getBytes reject — encode via the ABI coder.
          result = ethers.AbiCoder.defaultAbiCoder().encode(
            ['uint256'],
            [ethers.parseEther('999')]
          );
        } else if (data.startsWith(ALLOWANCE_SELECTOR)) {
          result = ethers.AbiCoder.defaultAbiCoder().encode(
            ['uint256', 'uint256'],
            [ethers.parseEther('0.01'), 20796n]
          );
        } else {
          result = '0x';
        }
        break;
      }
      default:
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, error: { code: -32601, message: 'stub: unknown method' } })
        );
        return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply(result)));
  });
}

// NOTE: must use async spawn, NOT spawnSync — spawnSync blocks this
// process's event loop, so the in-process stub server could never answer
// the demo's requests (deadlock until timeout).
function runDemo(envExtra, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [DEMO_PATH, ...args], {
      env: { ...process.env, ...envExtra },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', reject);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('demo timed out after 30s'));
    }, 30000);
    child.on('exit', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test('demo: approves a valid request against the local stub RPC (no keys, no broadcast)', async () => {
  const server = http.createServer(stubHandler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const run = await runDemo(
      { PHAROS_RPC_URL: `http://127.0.0.1:${port}` },
      ['--sender', SENDER, '--payer', 'faucet']
    );
    assert.equal(run.status, 0, `demo should exit 0; stderr: ${run.stderr}`);
    const out = JSON.parse(run.stdout);
    assert.equal(out.approved, true);
    assert.equal(out.checks.activation.status, 'ACTIVATED');
    assert.equal(out.checks.pool.balancePros, '999.0');
    assert.equal(out.checks.simulation.reverted, false);
    assert.equal(out.signed, undefined, 'demo must never sign');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('demo: unreachable RPC fails gracefully as structured JSON, not a stack trace', async () => {
  const run = await runDemo(
    { PHAROS_RPC_URL: 'http://127.0.0.1:1' },
    ['--sender', SENDER, '--payer', 'faucet']
  );
  assert.notEqual(run.status, 0, 'demo should exit non-zero');
  const combined = `${run.stdout}\n${run.stderr}`;
  assert.match(combined, /"approved": false/);
  assert.match(combined, /ACTIVATION_CHECK_FAILED/);
  assert.doesNotMatch(combined, /^\s+at\s/m, 'no stack trace should leak to the user');
});

test('demo: missing --sender is a usage error (exit 2)', async () => {
  const run = await runDemo({ PHAROS_RPC_URL: 'http://127.0.0.1:1' }, ['--payer', 'faucet']);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /USAGE_ERROR/);
});
