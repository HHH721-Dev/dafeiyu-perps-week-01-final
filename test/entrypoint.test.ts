import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test('sandbox entrypoint copies PREDICTED.json byte-identically on repeated runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perps-entry-'));
  try {
    const botDir = join(dir, 'bot');
    mkdirSync(botDir, { recursive: true });
    copyFileSync(join(repoRoot, 'PREDICTED.json'), join(botDir, 'PREDICTED.json'));
    const sourceBytes = readFileSync(join(repoRoot, 'PREDICTED.json'));

    const outputs: Buffer[] = [];
    for (const run of ['a', 'b']) {
      const outDir = join(dir, `out-${run}`);
      const result = spawnSync(process.execPath, ['main.ts'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          CT_API_KEY: '',
          RACE_COMMIT8: '',
          RUN_LIVE_BOT: '0',
          MAKEFUN_SANDBOX_ONLY: '1',
          MAKEFUN_BOT_DIR: botDir,
          MAKEFUN_OUTPUT_DIR: outDir,
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const copied = readFileSync(join(outDir, 'PREDICTED.json'));
      assert.deepEqual(copied, sourceBytes);
      outputs.push(copied);
    }
    assert.deepEqual(outputs[0], outputs[1]);
    const parsed = JSON.parse(outputs[0].toString('utf8'));
    assert.equal(parsed.handle, 'dafeiyu-perps');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repository surface keeps main.ts as the only root entrypoint and required metadata', () => {
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const firstLines = readme.split('\n').slice(0, 8).join('\n');
  assert.ok(firstLines.includes('https://make.fun/badge/predicted-perps-week-01.svg'));
  assert.ok(
    firstLines.includes(
      'https://make.fun/badge/predicted-perps-week-01/HHH721-Dev/dafeiyu-perps-week-01-final/rank.svg',
    ),
  );
  assert.ok(
    firstLines.includes(
      'https://make.fun/badge/predicted-perps-week-01/HHH721-Dev/dafeiyu-perps-week-01-final/reward.svg',
    ),
  );
  assert.equal(/\{owner\}|\{repo\}/.test(readme), false);
  const license = readFileSync(join(repoRoot, 'LICENSE'), 'utf8');
  assert.ok(license.includes('SPDX-License-Identifier: MIT'));
  const agent = readFileSync(join(repoRoot, 'AGENT.md'), 'utf8');
  assert.ok(agent.length > 200);
  const owner = JSON.parse(readFileSync(join(repoRoot, '.makefun/owner.json'), 'utf8'));
  assert.ok(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner.wallet));
});
