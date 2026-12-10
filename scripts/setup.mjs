#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Setup: fetch the two starter-kit libs this repo deliberately does NOT
 * vendor, because the upstream repository ships no LICENSE file and those
 * two files carry no license header (checked 10 Dec 2026).
 *
 *   - lib/env_and_rpc.mjs  (RPC helpers + config loader)
 *   - lib/gas_sizer.mjs    (0x53 gas sizing + upfront budget calculator)
 *
 * Both are downloaded from the pinned starter-kit commit below and
 * verified against their SHA-256 checksums before being written to
 * guard/lib/. The third lib, guard/lib/sponsored_tx.js, IS vendored here
 * because it carries an SPDX Apache-2.0 header.
 *
 * Source: https://github.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit
 * Pinned commit: 9e5d8d65ab04525ca082cc3f1d99bc3fba689e9d
 *   ("Merge pull request #2 … Add ChallengeSponsor for the Step 2 quota
 *   exercises", 9 Dec 2026).
 *
 * Usage:
 *   npm run setup        # download + verify + write guard/lib/*.mjs
 *
 * Requires network access to raw.githubusercontent.com. Re-running is
 * safe: files are re-downloaded and re-verified every time.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PINNED_COMMIT = '9e5d8d65ab04525ca082cc3f1d99bc3fba689e9d';
const BASE_URL =
  `https://raw.githubusercontent.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit/${PINNED_COMMIT}/lib`;

const FILES = Object.freeze([
  {
    name: 'env_and_rpc.mjs',
    sha256: '30b7375d8b5b242ee2fdd6a3518b281b3345594832421f28c8a2ccf44c31fa4a',
  },
  {
    name: 'gas_sizer.mjs',
    sha256: '843da7a5f087276c5eccf1a49f483c242210b25e65aa90d42924c9c8c5ece26f',
  },
]);

const libDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'guard', 'lib');

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function main() {
  await mkdir(libDir, { recursive: true });
  for (const file of FILES) {
    const url = `${BASE_URL}/${file.name}`;
    let res;
    try {
      res = await fetch(url, { redirect: 'follow' });
    } catch (err) {
      throw new Error(`setup: could not download ${url}: ${err.message}`);
    }
    if (!res.ok) {
      throw new Error(`setup: download failed for ${url}: HTTP ${res.status}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const digest = sha256Hex(bytes);
    if (digest !== file.sha256) {
      throw new Error(
        `setup: checksum mismatch for ${file.name}\n` +
          `  expected: ${file.sha256}\n` +
          `  got:      ${digest}\n` +
          `  Refusing to write. The pinned upstream file may have changed — update the pinned commit + checksums deliberately, never blindly.`
      );
    }
    await writeFile(path.join(libDir, file.name), bytes);
    console.log(`setup: ${file.name} OK (sha256 ${digest.slice(0, 12)}…)`);
  }
  console.log(`setup: wrote ${FILES.length} file(s) to guard/lib/`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
