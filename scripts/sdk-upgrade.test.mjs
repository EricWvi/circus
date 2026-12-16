import { createHash } from 'node:crypto';
import { complete } from './sdk-upgrade/native.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import worker from '../worker/package.json' with { type: 'json' };
import harness from '../tests/parity/native-capture/package.json' with { type: 'json' };
import { cases } from '../tests/parity/native-capture/cases.mjs';

test('worker and native capture pin the same exact Claude Agent SDK', () => {
  const sdk = '@anthropic-ai/claude-agent-sdk';
  assert.match(worker.dependencies[sdk], /^\d+\.\d+\.\d+$/);
  assert.equal(worker.dependencies[sdk], harness.dependencies[sdk]);
});

test('every native fixture has a unique capture definition', () => {
  const root = new URL('../tests/parity/fixtures/native/', import.meta.url);
  const files = readdirSync(root, { recursive: true }).filter(p => p.endsWith('.json') && p !== 'tools.json');
  const ids = cases.map(c => c.id);
  assert.equal(ids.length, new Set(ids).size);
  for (const path of files) assert.ok(ids.includes(path.split('/').at(-1).slice(0, -5)), path);
});

test('a native snapshot needs a fresh success and matching bytes for every case', () => {
  const bytes = Buffer.from(JSON.stringify({ case: 'read-a', steps: [{}] }));
  const files = new Map([['tools.json', Buffer.from('[]')], ['Read/read-a.json', bytes]]);
  const row = { case: 'read-a', steps: 1, sha256: createHash('sha256').update(bytes).digest('hex') };
  const ids = ['read-a'];
  assert.ok(complete([row], files, ids));
  for (const rows of [[], [row, row], [{ ...row, error: 'failed' }], [{ ...row, steps: 2 }], [{ ...row, sha256: 'old' }]]) {
    assert.equal(complete(rows, files, ids), false);
  }
  assert.equal(complete([row], files, ['read-b']), false);
  files.delete('tools.json');
  assert.equal(complete([row], files, ids), false);
});

test('incomplete prompt comparisons fail with one diagnostic', t => {
  const root = resolve(import.meta.dirname, '..');
  mkdirSync(join(root, '.tmp'), { recursive: true });
  const dir = mkdtempSync(join(root, '.tmp', 'prompt-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = join(dir, 'partial');
  mkdirSync(capture);
  function check(reason) {
    const result = spawnSync(process.execPath, ['worker/capture/run.ts', '--compare', 'partial', 'partial'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, CIRCUS_CAPTURE_OUT: dir },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr.trim(), reason);
    assert.equal(result.stderr.trim().split('\n').length, 1);
  }
  check(/No normalized dumps/);
  writeFileSync(join(capture, 'main.txt'), '[first HTTP]\nGET');
  check(/main\.tsv/);
  writeFileSync(join(capture, 'main.tsv'), 'section\tbytes\tcharacters\nfirst HTTP\tinvalid\t3\n');
  check(/Invalid section or size data/);
});
