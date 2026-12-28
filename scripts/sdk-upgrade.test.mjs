import { createHash } from 'node:crypto';
import { complete } from './sdk-upgrade/native.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function captureDir(t) {
  const root = resolve(import.meta.dirname, '../.tmp');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'capture-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only the matching Codex turn metadata snapshot is optional on either side', async t => {
  const { compare, render } = await import('../worker/capture/output.ts');
  const before = captureDir(t);
  const after = captureDir(t);
  const head = 'a'.repeat(40);
  function write(dir, hash, key = 'x-codex-turn-metadata') {
    const metadata = JSON.stringify({ model: 'model', ...(hash && {
      workspaces: { '/fixture/project': { latest_git_commit_hash: hash, has_changes: true } },
    }) });
    const request = { method: 'POST', path: '/', headers: { [key]: metadata }, body: { client_metadata: { [key]: metadata } } };
    writeFileSync(join(dir, 'codex-ask.json'), JSON.stringify({
      root: '/fixture', projectHead: dir === after ? head : undefined, requests: [request],
    }));
    render(dir);
  }
  write(before, head);
  write(after);
  assert.equal(compare(before, after), 0);
  write(before);
  write(after, head);
  assert.equal(compare(before, after), 0);
  write(before, 'b'.repeat(40));
  assert.throws(() => compare(before, after), /Unexpected Codex fixture Git HEAD/);
  write(before, head, 'other');
  write(after, undefined, 'other');
  assert.equal(compare(before, after), 2);
});

test('Codex capture rejects leaked agent question tools and any repeated resume entry', async t => {
  const { render } = await import('../worker/capture/output.ts');
  const dir = captureDir(t);
  function check(name, bodies) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify({
      root: '/fixture', requests: bodies.map(body => ({ method: 'POST', path: '/', headers: {}, body })),
    }));
    render(dir);
  }
  const direct = { tools: [{ name: 'send_message_to_user_async' }], input: [] };
  const catalog = { input: [{ type: 'custom_tool_call_output', call_id: 'catalog', output: [{ text: 'catalog:exec_command' }] }] };
  check('codex-agent', [direct, catalog]);
  direct.tools.push({ name: 'request_user_input' });
  assert.throws(() => check('codex-agent', [direct, catalog]), /unexpected tool catalog/);
  direct.tools.pop();
  catalog.input[0].output[0].text += ',message_user__request_user_input_async';
  assert.throws(() => check('codex-agent', [direct, catalog]), /unexpected tool catalog/);
  rmSync(join(dir, 'codex-agent.json'));
  const input = ['<circus_001>', '<circus_002>', '<circus_memory_001>'].map(content => ({ role: 'developer', content }));
  for (const entry of input) {
    assert.throws(() => check('codex-main-resume', [{ input }, { input: [...input, entry] }]), /repeated <circus_/);
  }
});

test('Claude capture normalizes only instruction fingerprints and retains the measured field size', async t => {
  const { compare, render } = await import('../worker/capture/output.ts');
  const before = captureDir(t);
  const after = captureDir(t);
  function write(dir, instructions, note = 'stable') {
    const body = { safeguards: [{ classifier_context: { text_provenance: { instructions, note } } }] };
    const request = { method: 'POST', path: '/', headers: {}, body };
    writeFileSync(join(dir, 'claude-main.json'), JSON.stringify({ root: '/fixture', requests: [request] }));
    render(dir);
    const size = Buffer.byteLength(JSON.stringify(body, null, 2));
    assert.ok(readFileSync(join(dir, 'claude-main.tsv'), 'utf8').includes('first fields\t' + size + '\t'));
  }
  write(before, ['a'.repeat(32)]);
  write(after, ['b'.repeat(32)]);
  assert.equal(compare(before, after), 0);
  write(after, ['b'.repeat(32)], 'changed');
  assert.equal(compare(before, after), 1);
  write(after, ['b'.repeat(32), 'c'.repeat(32)]);
  assert.equal(compare(before, after), 1);
  write(before, ['a'.repeat(32), 'd'.repeat(32)]);
  assert.equal(compare(before, after), 0);
  write(after, ['b'.repeat(32), 'b'.repeat(32)]);
  assert.equal(compare(before, after), 1);
});
