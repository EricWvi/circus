// Collect evidence in order. A failing check is reported, never accepted or fixed here.
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cases } from '../../tests/parity/native-capture/cases.mjs';
import { complete } from './native.mjs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

const { SDK_KIND: kind, SDK_VERSION: version } = process.env;
if (!['claude', 'codex'].includes(kind) || !/^\d+\.\d+\.\d+$/.test(version)) fail('Use KIND=claude or codex and VERSION=x.y.z');
const claude = kind === 'claude';
const name = claude ? '@anthropic-ai/claude-agent-sdk' : '@openai/codex';
const root = resolve(import.meta.dirname, '../..');
const harness = join(root, 'tests/parity/native-capture');
const fixtures = join(root, 'tests/parity/fixtures/native');
const saved = process.env.SDK_BASELINE;
function git(...args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) fail(r.error?.message ?? r.stderr.trim());
  return r.stdout.trim();
}
function pin(dir) {
  const file = join(dir, 'worker/package.json');
  if (!existsSync(file)) throw Error('Missing ' + file);
  const value = JSON.parse(readFileSync(file, 'utf8')).dependencies?.[name];
  if (!value) throw Error('Missing ' + name + ' in ' + file);
  return value;
}
const ref = saved && git('rev-parse', '--verify', '--end-of-options', saved + '^{commit}');
const reportRoot = join(root, '.tmp/sdk-upgrade', kind + '-' + version);
const out = existsSync(reportRoot) ? join(reportRoot, 'run-' + Date.now()) : reportRoot;
const prompts = join(out, 'prompts');
const surface = claude ? 'worker/sdk-surface.generated.md' : 'worker/src/codex/protocol';
const env = {
  ...process.env, CIRCUS_CAPTURE_OUT: prompts,
  VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? '4',
};
delete env.CIRCUS_CAPTURE_CLAUDE_TOKEN;
const summary = [`# ${name} ${version}`, ''];
function note(label, status) {
  console.log(label, status);
  summary.push(`- ${label} — ${status}`);
  writeFileSync(join(out, 'summary.md'), summary.join('\n') + '\n');
}
function run(label, cmd, args, cwd = root, diff = false) {
  const log = join(out, label + '.log');
  const fd = openSync(log, 'w');
  let result;
  try {
    result = spawnSync(cmd, args, { cwd, env, stdio: ['ignore', fd, fd] });
  } finally {
    closeSync(fd);
  }
  const ok = result.status === 0 || (diff && result.status === 1);
  note(label, result.error?.message ?? `exit ${result.status ?? result.signal} ([log](${label}.log))`);
  if (!ok) process.exitCode = 1;
  return ok;
}
function worker(label, script, ...args) {
  return run(label, 'npm', ['-w', 'worker', 'run', script, ...args]);
}
function capture(label, dir = root) {
  const prior = process.exitCode;
  const ok = run(label, 'npm', ['-w', 'worker', 'run', 'capture'], dir);
  const log = readFileSync(join(out, label + '.log'), 'utf8');
  const missing = log.match(/Missing [^\n]+Install [^\n]+\/devices[^\n]+/);
  if (!ok && missing) {
    process.exitCode = prior;
    note(label, 'SKIP ' + missing[0]);
    return;
  }
  const id = log.match(/^Capture (\S+)$/m)?.[1];
  if (id) {
    const target = join(prompts, id);
    // Older baselines predate CIRCUS_CAPTURE_OUT.
    const legacy = join(dir, 'worker/.tmp/prompt-capture', id);
    if (!existsSync(target) && existsSync(legacy)) {
      cpSync(legacy, target, { recursive: true });
      if (existsSync(legacy + '-repeat')) cpSync(legacy + '-repeat', target + '-repeat', { recursive: true });
    }
    if (ok && existsSync(target) && readdirSync(target).some(f => f.endsWith('.txt'))) return id;
  }
  note(label, 'SKIP no complete normalized prompt capture. Check the capture log.');
  process.exitCode = 1;
}
function bump(dir) {
  const file = join(dir, 'package.json');
  const raw = readFileSync(file, 'utf8');
  const current = JSON.parse(raw).dependencies[name];
  if (!current) throw Error('Missing pin in ' + file);
  note(dir === root + '/worker' ? 'worker' : 'native capture', current + ' → ' + version);
  const updated = raw.replace(new RegExp('("' + name + '"\\s*:\\s*")[^"]+"'), (_, prefix) => prefix + version + '"');
  if (JSON.parse(updated).dependencies[name] !== version) throw Error('Could not update ' + file);
  writeFileSync(file, updated);
}
function files(dir) {
  return readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.json')).sort();
}
function native(label) {
  env.CIRCUS_NATIVE_OUTPUT = join(out, label + '-diagnostics');
  const ok = run(label, 'node', ['capture.mjs'], harness);
  const report = join(env.CIRCUS_NATIVE_OUTPUT, 'last-run.json');
  if (!existsSync(report)) return;
  copyFileSync(report, join(out, label + '.json'));
  if (!ok) return;
  try {
    const rows = JSON.parse(readFileSync(report));
    const snapshot = new Map(files(fixtures).map(f => [f, readFileSync(join(fixtures, f))]));
    if (!complete(rows, snapshot, cases.map(c => c.id))) return;
    for (const f of snapshot.keys()) cpSync(join(fixtures, f), join(out, label, f));
    return snapshot;
  } catch (error) {
    note(label, error.message);
  }
}

function captureBaseline(baseline) {
  if (ref) {
    if (!run('baseline-clone', 'git', ['clone', '--local', '--no-checkout', root, baseline]) ||
        !run('baseline-checkout', 'git', ['checkout', '--detach', ref], baseline)) throw Error('Cannot restore saved baseline.');
    if (pin(baseline) === version) throw Error('Saved baseline must pin a different version.');
    note('Saved baseline', ref + ' (' + pin(baseline) + ')');
  }
  if (!run('baseline-install', 'npm', ['ci', '--no-audit', '--cache', join(root, '.tmp/npm-cache')], baseline)) throw Error('Baseline install failed');
  cpSync(join(baseline, surface), join(out, 'surface-before'), { recursive: true });
  return capture('prompt-before', baseline);
}

function collect() {
  if (!ref && (pin(root) === version || git('status', '--porcelain'))) {
    throw Error('The target is already pinned or the worktree is dirty. Use a clean pre-upgrade tree or REUSE_BASELINE=<trusted pre-upgrade Git revision>.');
  }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  console.log(out);
  // Long absolute paths make the CLI shorten project keys with a hash
  // of the random project directory. Keep the temporary checkout shallow.
  const baseline = ref ? mkdtempSync(join(root, '.tmp/b-')) : root;
  let before;
  try {
    before = captureBaseline(baseline);
  } finally {
    if (ref) rmSync(baseline, { recursive: true, force: true });
  }
  bump(join(root, 'worker'));
  if (claude) bump(harness);
  const install = ['install', '--no-audit', '--cache', '.tmp/npm-cache'];
  if (!run('install', 'npm', install)) throw Error('Worker install failed');
  if (claude && !run('native-install', 'npm', install, harness)) throw Error('Capture install failed');
  worker('manifest', 'manifest');
  worker('surface', claude ? 'sdk-surface' : 'codex:protocol');
  cpSync(join(root, surface), join(out, 'surface-after'), { recursive: true });
  run('surface-diff', 'git', ['diff', '--no-index', 'surface-before', 'surface-after'], out, true);
  worker('typecheck', 'typecheck');
  const after = capture('prompt-after');
  if (before && after) worker('prompt-diff', 'capture', '--', '--compare', before, after);
  else note('prompt-diff', 'SKIP missing normalized capture');
  if (claude) {
    run('record-sdk', 'node', ['worker/scripts/record-sdk.mjs']);
    const first = native('native-first');
    const second = native('native-second');
    if (!first || !second) {
      note('Native bytes', 'cannot verify: missing or incomplete run, case set, step count or fixture digest');
      process.exitCode = 1;
    } else {
      const changed = [...first.keys()].filter(file => !first.get(file).equals(second.get(file) ?? Buffer.alloc(0)));
      note('Native bytes', changed.length ? 'different files ' + changed.join(', ') : first.size + ' identical files');
      if (changed.length) process.exitCode = 1;
    }
    env.CIRCUS_NATIVE_OUTPUT = join(out, 'measurements');
    for (const [script, ...args] of [['thresholds'], ['sleep-encoding'], ['sleep-encoding', '--supplement'],
      ['sleep-encoding', '--units'], ['amp-huge'], ['amp-huge', '--bisect'], ['size-text']]) {
      run('measure-' + script + args.join(''), 'node', ['measure-' + script + '.mjs', ...args], harness);
    }
    delete env.CIRCUS_NATIVE_OUTPUT;
  }
  run('pins', 'node', ['--test', 'scripts/sdk-upgrade.test.mjs']);
  worker('worker-tests', 'test');
  run('parity', 'go', ['test', '-count=1', '-run', 'Parity|Fixture|ReadSizeTextMatchesNativeProbes',
    './internal/daemon/bashtool', './internal/daemon/fstools', './internal/controlplane/webapi', './internal/testutil/fakeworker']);
  if (claude) {
    run('parity-diff', 'task', ['parity-diff']);
    const log = readFileSync(join(out, 'parity-diff.log'), 'utf8');
    for (const [i, match] of [...log.matchAll(/^Report: (\.tmp\/diff-runs\/[^/]+)\/report.md$/gm)].entries()) {
      cpSync(join(root, match[1]), join(out, 'diff-' + i), { recursive: true });
    }
  }
  note('Collection', 'Inspect all logs, upstream release notes and the working tree before writing the upgrade record.');
}

try { collect(); } catch (error) { fail(error.message); }
