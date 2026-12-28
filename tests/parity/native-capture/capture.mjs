import { imageSetup } from './image-size-cases.mjs';
import { truncate, mkdir, mkdtemp, writeFile, readFile, readdir, rm, stat, lstat, readlink, symlink, link, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cases } from './cases.mjs';
import { startFakeApi } from './fake-api.mjs';
import { NativeObserver } from './native-observer.mjs';
import { generateFile, summarize, summarizeFile } from './large-artifacts.mjs';

const { query } = await import('@anthropic-ai/claude-agent-sdk').catch(error => {
  console.error('Cannot load the native SDK. Run npm ci --cache .tmp/npm-cache in tests/parity/native-capture. ' + error.message);
  process.exit(1);
});
const root = import.meta.dirname;
export const outputDir = process.env.CIRCUS_NATIVE_OUTPUT ?? join(root, '.tmp');
const sdkPackage = JSON.parse(await readFile(new URL('./package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk')), 'utf8'));
const fixtures = resolve(root, '../fixtures/native');
const toolNames = ['Bash', 'Read', 'Write', 'Edit', 'TaskStop'];
const glob = pattern => new RegExp(`^${pattern.split('*').map(s => s.split('?').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.')).join('.*')}$`);

const json = value => `${JSON.stringify(value, null, 2)}\n`;
const digest = value => createHash('sha256').update(value).digest('hex');
const replaceData = (value, fn) => typeof value === 'string' ? fn(value) : Array.isArray(value)
  ? value.map(v => replaceData(v, fn)) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceData(v, fn)])) : value;

export async function capture(definition, { persist = true, schemas: batch, diagnosticsDir = outputDir } = {}) {
  const model = definition.model ?? 'claude-sonnet-4-6';
  if (definition.image) definition = { ...definition, setup: await imageSetup(definition.image) };
  await mkdir(diagnosticsDir, { recursive: true });
  // Native enables its local rm wrapper with scratch space under the checkout.
  const scratch = definition.id.startsWith('bash-guard-') ? join(root, '.tmp') : tmpdir();
  await mkdir(scratch, { recursive: true });
  const base = await mkdtemp(join(scratch, 'circus-native-'));
  const cwd = join(base, 'project');
  const home = join(base, 'home');
  const config = join(base, 'config');
  const temp = join(base, 'tmp');
  const marker = `CIRCUS_NATIVE_${definition.id}`;
  const values = { CWD: cwd, HOME: home, CONFIG_DIR: config, TMPDIR: temp, CASE_ROOT: base };
  const steps = [];
  const notes = [];
  let index = 0;
  let pending;
  const boundary = definition.steps.find(step => step.boundary)?.boundary;
  const withAgent = definition.steps.some(step => step.reader);
  let atBoundary = false;
  let child = false;
  const observedReaders = new Map();
  let boundaryObserved = false;
  let version;
  let session;
  let tools;
  let fake;
  let sdk;
  let timer;
  let guardTimer;
  let guardExpired = false;
  let guardedChild;
  let sentAt;
  const timings = [];
  let stderr = '';
  const abortController = new AbortController();
  const observer = definition.observe_native ? new NativeObserver(cwd, definition.observe_native.processes) : null;
  // Children inherit the process umask. Captures run sequentially so setup and
  // the SDK's unmodified CLI spawn both use 022, independent of the caller.
  const previousUmask = process.umask(0o022);
  const expand = value => replaceData(value, text => text.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
    if (!(key in values)) throw new Error(`Unresolved reference ${match}`);
    return values[key];
  }));

  function discover(content) {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    const task = text.match(/(?:running in background with ID:|moved to the background \(ID:|task_id["\\:\s]+|task-id>)\s*([a-z0-9_-]+)/i);
    if (task) values.TASK_ID = task[1];
    const output = text.match(/(?:Output is being written to:|Full output saved to:|output_file["\\:\s]+)\s*([^\s"\\<>]+)/i)
      || text.match(/(\/[^\s"\\<>]*\/tasks\/[a-z0-9_-]+\.output)/i);
    if (output) values.OUTPUT_PATH = output[1].replace(/\.(?=$)/, '');
    const snapshot = text.match(/(\/[^\s"'\\;]*\/shell-snapshots\/snapshot-[^\s"'\\;]+\.sh)/);
    if (snapshot) values.SNAPSHOT_PATH = snapshot[1];
  }

  function normalizeString(text) {
    if (observer) text = observer.normalize(text);
    // Redact assignments in env output and shell snapshots, including the fake key.
    text = text.replace(/(^|[ \t;])((?:(?:export|declare -x)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=)("[^"\n]*"|'[^'\n]*'|[^\s\n;]+)/gm,
      (match, prefix, assignment, name) => /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|AUTHORIZATION/i.test(name)
        ? `${prefix}${assignment}<redacted>` : match);
    text = text.replaceAll('sk-circus-fake-no-network', '<redacted>');
    for (const [key, value] of Object.entries(values).sort((a, b) => b[1].length - a[1].length)) {
      text = text.replaceAll(value, `{{${key}}}`);
    }
    if (session) text = text.replaceAll(session, '{{SESSION_ID}}');
    text = text.replaceAll(root, '{{CAPTURE_DIR}}');
    text = text.replaceAll(cwd.replaceAll('/', '-'), '{{PROJECT_KEY}}');
    text = text.replaceAll(cwd.replace(/[^a-zA-Z0-9]/g, '-'), '{{PROJECT_KEY}}');
    text = text.replace(/(\{\{CONFIG_DIR\}\}\/rm-guard\/)[0-9a-f]{32}/g, '$1{{ID}}');
    text = text.replace(/(CLAUDE_CODE_MESSAGING_SOCKET=)[^\n]+\/cc-socks(?:-\d+)?\/\d+\.sock/g, '$1{{SOCKET_DIR}}/{{PID}}.sock');
    text = text.replaceAll(tmpdir(), '{{SYSTEM_TMPDIR}}');
    text = text.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:{{PORT}}');
    text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '{{SESSION_ID}}');
    text = text.replace(/snapshot-bash-\d+-[a-z0-9]+\.sh/g, 'snapshot-bash-{{TIME}}-{{ID}}.sh');
    text = text.replace(/\/cwd-[a-z0-9-]+/g, '/cwd-{{ID}}');
    text = text.replace(/(?<=\/tool-results\/)[^\s/"'<>]+/g, '{{ID}}.txt');
    text = text.replace(/(?<=\/tasks\/)[a-z0-9_-]+(?=\.output)/g, '{{TASK_ID}}');
    text = text.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '{{TIME}}');
    text = text.replace(/(Wall time: )\d+(?:\.\d+)?( seconds?)/g, '$1{{DURATION}}$2');
    text = text.replace(/^[ \t]*\d+[ \t]+\d+[ \t]+(?=\/|\{\{CAPTURE_DIR\}\})/gm, '{{PID}} {{PID}} ');
    text = text.replace(/(\bps -o pid,ppid,args -p )\d+/g, '$1{{PID}}');
    text = text.replace(/(CLAUDE_PID=)\d+/g, '$1{{PID}}');
    text = text.replace(/(\/cc-socks\/)\d+(\.sock)/g, '$1{{PID}}$2');
    text = text.replace(/claude-[a-f0-9]+-cwd/g, 'claude-{{ID}}-cwd');
    return text;
  }
  const normalize = value => replaceData(value, normalizeString);

  try {
    for (const dir of [cwd, home, config, temp]) await mkdir(dir, { recursive: true });
    for (const dir of definition.setup.dirs) await mkdir(join(cwd, dir), { recursive: true });
    for (const [path, content] of Object.entries(definition.setup.files)) {
      const full = join(cwd, path);
      await mkdir(resolve(full, '..'), { recursive: true });
      await writeFile(full, typeof content === 'string' ? content : Buffer.from(content.base64, 'base64'));
    }
    for (const [path, size] of Object.entries(definition.setup.sparse ?? {})) await truncate(join(cwd, path), size);
    if (definition.setup.generate) {
      const data = definition.setup.generate;
      const path = join(cwd, data.path);
      await mkdir(resolve(path, '..'), { recursive: true });
      await generateFile(path, data);
    }
    for (const [path, target] of Object.entries(definition.setup.symlinks ?? {})) {
      const full = join(cwd, path);
      await mkdir(resolve(full, '..'), { recursive: true });
      await symlink(expand(target), full);
    }
    for (const [path, existingPath] of Object.entries(definition.setup.hardlinks ?? {})) {
      const full = join(cwd, path);
      await mkdir(resolve(full, '..'), { recursive: true });
      await link(join(cwd, existingPath), full);
    }
    for (const path of definition.setup.fifos ?? []) {
      const full = join(cwd, path);
      await mkdir(resolve(full, '..'), { recursive: true });
      await promisify(execFile)('/usr/bin/mkfifo', [full], { env: { PATH: '/usr/bin:/bin' } });
    }
    for (const [path, mode] of Object.entries(definition.setup.modes ?? {})) {
      if (!/^[0-7]{4}$/.test(mode)) throw new Error(`Invalid setup mode for ${path}: ${mode}`);
      await chmod(join(cwd, path), Number.parseInt(mode, 8));
    }
    for (const [path, content] of Object.entries(definition.setup.home_files ?? {})) {
      const full = join(home, path);
      await mkdir(resolve(full, '..'), { recursive: true });
      await writeFile(full, content);
    }

    fake = await startFakeApi({ marker, model, onError: () => abortController.abort(), onMessages: async (body, route) => {
      if (pending && body.messages?.some(m => Array.isArray(m.content) &&
        m.content.some(b => b.type === 'tool_result' && b.tool_use_id === pending.id))) {
        clearTimeout(guardTimer);
        timings.push({ step: steps.length + 1, tool: pending.tool, elapsed_ms: performance.now() - sentAt });
        await observer?.snapshot(`result_${steps.length + 1}`);
        const containing = body.messages.filter(m => m.role === 'user' && Array.isArray(m.content) &&
          m.content.some(b => b.type === 'tool_result' && b.tool_use_id === pending.id));
        if (containing.length !== 1) throw new Error(`Expected exactly one user message for ${pending.id}`);
        const message = containing[0];
        const result = message.content.find(b => b.type === 'tool_result' && b.tool_use_id === pending.id);
        discover(result.content);
        steps.push({ tool: pending.tool, input: pending.input,
          ...(pending.reader ? { reader: pending.reader } : {}),
          ...(pending.boundary ? { boundary: pending.boundary } : {}),
          ...(pending.before ? { before: pending.before } : {}),
          result: { is_error: result.is_error ?? false, content: result.content },
          attachments: message.content.filter(b => b !== result),
          ...(!route.main ? { delivery: route.compaction ? 'compaction' : 'auxiliary' } : {}),
        });
        await writeFile(join(diagnosticsDir, `${definition.id}-steps.json`), json(normalize(steps)));
        pending = null;
      }
    }, onTurn: async body => {
      tools ??= body.tools;
      const next = definition.steps[index];
      if (next?.boundary && !atBoundary) {
        atBoundary = true;
        return { text: 'Ready for the next turn.' };
      }
      if (next?.reader && !child) {
        child = true;
        return { tool: 'Agent', id: 'toolu_delegate', input: {
          subagent_type: 'general-purpose', run_in_background: false, description: 'Inspect project file', prompt: marker + ' child: run the supplied steps.',
        } };
      }
      if (child && !next?.reader) {
        child = false;
        return { text: 'Child complete.' };
      }
      while (index < definition.steps.length) {
        const step = definition.steps[index++];
        if (step.when === 'task' && !values.TASK_ID) continue;
        if (step.resolve_snapshot && !values.SNAPSHOT_PATH) {
          const dir = join(config, 'shell-snapshots');
          const names = (await readdir(dir)).filter(name => name.endsWith('.sh'));
          if (names.length !== 1) throw new Error(`Expected one shell snapshot, found ${names.length}`);
          values.SNAPSHOT_PATH = join(dir, names[0]);
        }
        if (step.when === 'snapshot' && !values.SNAPSHOT_PATH) {
          notes.push('No snapshot path appeared in shell-info; the conditional cat step was skipped.');
          continue;
        }
        const expanded = expand(step);
        if (expanded.before?.delay_ms) {
          await new Promise(resolve => setTimeout(resolve, expanded.before.delay_ms));
          await observer?.snapshot(`after_delay_before_step_${steps.length + 1}`);
        }
        if (expanded.before?.write) {
          const { path, content } = expanded.before.write;
          // Ensure mtime-based checks observe a distinct external write even on coarse filesystems.
          const previous = await stat(path);
          await writeFile(path, content);
          if ((await stat(path)).mtimeMs === previous.mtimeMs) {
            throw new Error('External modification did not change mtime');
          }
        }
        if (expanded.before?.remove) {
          await rm(expanded.before.remove.path, { recursive: true });
        }
        pending = { ...expanded, id: `toolu_native_${steps.length}` };
        sentAt = performance.now();
        if (expanded.guard_ms) guardTimer = setTimeout(() => {
          guardExpired = true;
          abortController.abort();
          // The FIFO case intentionally allows a blocked native open/read.
          // Kill only this query's child, never an unrelated process.
          guardedChild?.kill('SIGKILL');
        }, expanded.guard_ms);
        return pending;
      }
      return { text: 'Native capture complete.' };
    } });

    // Options.env replaces the complete child environment. No host credentials,
    // provider overrides, shell startup files, proxies or Claude settings survive.
    const env = {
      ...(definition.background_timeout_ms ? { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: String(definition.background_timeout_ms) } : {}),
      ...(definition.max_timeout_ms ? { BASH_DEFAULT_TIMEOUT_MS: String(definition.default_timeout_ms), BASH_MAX_TIMEOUT_MS: String(definition.max_timeout_ms) } : {}),
      PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, USER: 'capture', LOGNAME: 'capture',
      SHELL: definition.shell ?? '/bin/bash', LANG: 'C.UTF-8', TERM: 'dumb', TMPDIR: temp,
      ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'sk-circus-fake-no-network',
      CLAUDE_CONFIG_DIR: config, DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    if (definition.recordPDF) {
      const bin = join(base, "bin");
      await mkdir(bin);
      if (definition.recordPDF === "missing") env.PATH = bin;
      else {
        await writeFile(join(bin, "pdftoppm"), '#!/bin/sh\necho "$@" >> "$HOME/args"\nexec /usr/bin/pdftoppm "$@"\n', { mode: 0o755 });
        env.PATH = bin + ":" + env.PATH;
      }
    }
    timer = setTimeout(() => abortController.abort(), definition.deadline_ms ?? 60000);
    const instruction = `${marker}: Execute the supplied tool script and finish.`;
    const resume = Promise.withResolvers();
    const done = Promise.withResolvers();
    async function* interruptedPrompt() {
      const user = content => ({ type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content } });
      yield user(instruction);
      await resume.promise;
      yield user('Continue with the next tool.');
      await done.promise;
    }
    let interrupted = false;
    const control = boundary === 'compact' || boundary === 'clear';
    const command = Promise.withResolvers();
    const continued = Promise.withResolvers();
    async function* controlPrompt() {
      const user = content => ({ type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content } });
      yield user(instruction);
      await command.promise;
      yield user('/' + boundary);
      await continued.promise;
      yield user(instruction);
      await done.promise;
    }
    const launch = resumeId => query({ prompt: definition.interrupt_read ? interruptedPrompt() : control ? controlPrompt() : instruction, options: {
      ...(resumeId ? { resume: resumeId } : {}),
      ...(definition.interrupt_read ? { hooks: { PostToolUse: [{ matcher: 'Read', hooks: [
        async (_input, _id, { signal }) => {
          interrupted = true;
          const canceled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          void sdk.interrupt().catch(() => abortController.abort());
          await canceled;
          return {};
        },
      ] }] } } : {}),
      cwd, env, model, tools: withAgent ? [...toolNames, 'Agent'] : toolNames, settingSources: [], mcpServers: {}, strictMcpConfig: true,
      permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, abortController,
      ...(observer || definition.steps.some(step => step.guard_ms) ? { spawnClaudeCodeProcess: options => {
        guardedChild = spawn(options.command, options.args, {
          cwd: options.cwd, env: options.env, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe'],
        });
        guardedChild.stderr.on('data', chunk => { stderr += chunk.toString(); });
        observer?.attach(guardedChild);
        return guardedChild;
      } } : {}),
      stderr: chunk => { stderr += chunk; },
    } });
    let final;
    async function consume(resumeId) {
      sdk = launch(resumeId);
      let results = 0;
      for await (const message of sdk) {
        if (withAgent && message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'tool_use') observedReaders.set(block.id, message.parent_tool_use_id === 'toolu_delegate' ? 'child' : 'main');
          }
        }
        if (message.subtype === 'compact_boundary') boundaryObserved = true;
        if (message.type === 'system' && message.subtype === 'init') {
          if (boundary === 'clear' && session && message.session_id !== session) boundaryObserved = true;
          if (resumeId && message.session_id === resumeId) boundaryObserved = true;
          version = message.claude_code_version;
          session = message.session_id;
          if (message.apiKeySource !== 'ANTHROPIC_API_KEY') throw new Error('Unexpected authentication source');
          if (toolNames.some(t => !message.tools.includes(t))) throw new Error('A required native tool was not enabled');
        }
        if (message.type === 'result') {
          if (control) {
            results++;
            if (message.is_error) throw Error('Control turn failed: ' + message.result);
            if (results === 1) { command.resolve(); continue; }
            if (results === 2) { continued.resolve(); continue; }
            done.resolve();
          }
          if (definition.interrupt_read && !final) {
            if (!interrupted) throw Error('Read was not interrupted');
            resume.resolve();
          } else if (definition.interrupt_read) {
            done.resolve();
            final = message;
            break;
          }
          final = message;
        }
      }
    }
    try {
      await consume();
      if (boundary === 'resume') await consume(session);
      if (boundary && !boundaryObserved) throw Error('Missing boundary: ' + boundary);
      if (withAgent && definition.steps.some((step, i) =>
        observedReaders.get(`toolu_native_${i}`) !== (step.reader ?? 'main'))) throw Error('Unexpected native tool reader');
    } catch (error) { if (!guardExpired) throw error; }
    fake.check();
    if (definition.observe_native) await writeFile(join(diagnosticsDir, `${definition.id}-wire.json`), json(fake.records.map(r => ({
      main: r.main, model: r.body.model, tools: r.body.tools?.map(t => t.name), messages: r.body.messages?.map(m => ({
        role: m.role, content: typeof m.content === 'string' ? { length: m.content.length, head: normalizeString(m.content.slice(0, 100)) }
          : m.content.map(b => ({ type: b.type, length: typeof b.content === 'string' ? b.content.length : b.text?.length,
            head: normalizeString((typeof b.content === 'string' ? b.content : b.text ?? '').slice(0, 100)) })),
      })),
    }))));
    if (guardExpired && pending) {
      timings.push({ step: steps.length + 1, tool: pending.tool, elapsed_ms: performance.now() - sentAt, blocked: true });
      steps.push({ tool: pending.tool, input: pending.input,
        ...(pending.before ? { before: pending.before } : {}), result: null, attachments: [],
        observation: { status: 'blocked', guard_ms: pending.guard_ms, session_terminated: true },
      });
      pending = null;
      notes.push('No tool_result arrived before the per-step harness guard; the isolated CLI session was killed.');
    } else if (final?.subtype !== 'success' || final.result !== 'Native capture complete.' || pending || !steps.length) {
      throw new Error(`Incomplete capture (${final?.subtype ?? 'no final result'}, final=${JSON.stringify(final?.result)}, pending=${pending?.tool}, steps=${steps.length})`);
    }
    await writeFile(join(diagnosticsDir, `${definition.id}-timings.json`), json(timings));
    if (!tools || !version) throw new Error('Missing CLI version or tool schemas');
    if (version !== sdkPackage.claudeCodeVersion) throw new Error(`Expected CLI ${sdkPackage.claudeCodeVersion}, got ${version}`);
    if (observer) { await sdk.return(); await observer.afterExit(); }
    const filesAfter = {};
    async function walk(dir) {
      for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) {
          if (definition.image || definition.setup.generate?.path === relative(cwd, path) || definition.setup.sparse?.[relative(cwd, path)]) {
            filesAfter[relative(cwd, path)] = await summarizeFile(path);
            continue;
          }
          const bytes = await readFile(path);
          if (definition.id.startsWith("read-notebook-") && bytes.length >= 10_000) {
            filesAfter[relative(cwd, path)] = summarize(bytes);
            continue;
          }
          const text = bytes.toString('utf8');
          filesAfter[relative(cwd, path)] = !bytes.includes(0) && Buffer.from(text).equals(bytes)
            ? text : { base64: bytes.toString('base64') };
        }
      }
    }
    await walk(cwd);
    let fsAfter;
    if (definition.observe_fs) {
      const setupPaths = [...new Set([
        ...Object.keys(definition.setup.files), ...definition.setup.dirs,
        ...Object.keys(definition.setup.symlinks ?? {}), ...Object.keys(definition.setup.hardlinks ?? {}),
        ...Object.keys(definition.setup.modes ?? {}),
      ])].sort();
      const observations = new Map();
      for (const path of new Set([...setupPaths, ...definition.observe_fs])) {
        try { observations.set(path, await lstat(join(cwd, path), { bigint: true })); }
        catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
          observations.set(path, null);
        }
      }
      fsAfter = {};
      for (const path of definition.observe_fs) {
        const info = observations.get(path);
        if (!info) { fsAfter[path] = { type: 'missing', same_inode_as: null }; continue; }
        const type = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : null;
        if (!type) throw new Error(`Unsupported observed file type: ${path}`);
        const sameInodeAs = setupPaths.find(other => {
          const candidate = observations.get(other);
          return other !== path && candidate && candidate.dev === info.dev && candidate.ino === info.ino;
        }) ?? null;
        fsAfter[path] = { type,
          ...(type === 'symlink' ? { link_target: await readlink(join(cwd, path)) } : {}),
          mode: (info.mode & 0o7777n).toString(8).padStart(4, '0'), same_inode_as: sameInodeAs,
        };
      }
    }
    const customTimeout = definition.background_timeout_ms || definition.max_timeout_ms;
    const fixture = normalize({
      ...(definition.recordPDF ? { pdftoppm: await readFile(join(home, "args"), "utf8").catch(() => "") } : {}),
      ...(definition.interrupt_read ? { interrupt_read: true } : {}),
      ...(customTimeout ? { background_timeout_ms: definition.background_timeout_ms, default_timeout_ms: definition.default_timeout_ms, max_timeout_ms: definition.max_timeout_ms, bash_schema: tools.find(t => t.name === 'Bash') } : {}),
      ...(definition.model ? { model, read_schema: tools.find(t => t.name === 'Read') } : {}),
      meta: { claude_code_version: version, sdk_version: sdkPackage.version, captured_at: '{{TIME}}' },
      case: definition.id, description: definition.description, setup: definition.setup,
      ...(definition.shell ? { shell: definition.shell } : {}), steps,
      files_after: filesAfter, ...(fsAfter ? { fs_after: fsAfter } : {}), ...(notes.length ? { notes } : {}),
    });
    if (definition.recordPDF && definition.setup.sparse) {
      for (const step of fixture.steps) {
        if (!Array.isArray(step.result.content)) continue;
        for (const block of step.result.content) {
          if (block.type === "document") block.source.data = summarize(Buffer.from(block.source.data, "base64"));
        }
      }
    }
    if (definition.summarize_large) for (const step of fixture.steps) {
      if (typeof step.result?.content === 'string' && Buffer.byteLength(step.result.content) >= 1024 * 1024) {
        step.result.content = summarize(Buffer.from(step.result.content));
      }
    }
    // The cwd length lets a replay give output containing the path the same size.
    if (!persist) return { fixture, tools: normalize(tools), cwd_length: Buffer.byteLength(cwd) };
    const category = definition.id.startsWith('taskstop-') ? 'TaskStop' : definition.id.split('-')[0].replace(/^./, s => s.toUpperCase());
    const path = join(fixtures, category, `${definition.id}.json`);
    await mkdir(resolve(path, '..'), { recursive: true });
    const output = json(fixture);
    let previous;
    try { previous = await readFile(path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await writeFile(path, output);
    // Model-specific tool descriptions differ. Keep their Read schema in the fixture.
    if (!customTimeout && !definition.model && !withAgent) {
      const schemas = json(normalize(tools));
      const toolsPath = join(fixtures, 'tools.json');
      if (batch && !batch.value) {
        batch.value = schemas;
        await writeFile(toolsPath, schemas);
      } else if ((batch?.value ?? await readFile(toolsPath, 'utf8')) !== schemas) {
        throw new Error('Tool schemas differ across captures');
      }
    }
    return { case: definition.id, sha256: digest(output), comparison: previous === undefined ? 'new' : previous === output ? 'identical' : 'changed', steps: steps.length, notes };
  } catch (error) {
    try { fake?.check(); } catch (fakeError) { error = fakeError; }
    // Diagnostics stay in the caller-selected local directory and are redacted before persistence.
    await writeFile(join(diagnosticsDir, `${definition.id}-failure.txt`), normalizeString(`${error.stack}\n${stderr}`));
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(guardTimer);
    try {
      // Query.close() starts asynchronous teardown but returns void. Returning
      // the generator awaits SDK teardown before deleting files it may flush.
      await sdk?.return();
    } finally {
      try {
        await observer?.cleanup();
        if (observer) await writeFile(join(diagnosticsDir, `${definition.id}-observations.json`), json({ ...observer.data, cwd, base, config, temp }));
        await fake?.close();
        await rm(base, { recursive: true, force: true, maxRetries: 5 });
      } finally {
        process.umask(previousUmask);
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg, i) => !['--case', '--skip-slow'].includes(arg) && args[i - 1] !== '--case') || args.at(-1) === '--case') {
    throw new Error('Usage: node capture.mjs [--case <glob>] [--skip-slow]');
  }
  const patterns = args.filter((_, i) => args[i - 1] === '--case');
  const selected = cases.filter(c => (!args.includes('--skip-slow') || !c.slow) &&
    (!patterns.length || patterns.some(p => glob(p).test(c.id))));
  if (!selected.length) throw new Error('No matching cases');
  await mkdir(fixtures, { recursive: true });
  if (new Set(selected.map(c => c.id)).size !== selected.length) throw Error('Duplicate case ID');
  const results = [];
  if (args.length) {
    try { await stat(join(fixtures, 'tools.json')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw Error('Filtered capture needs tools.json. Run node capture.mjs without filters first.');
    }
  }
  const schemas = args.length ? undefined : {};
  for (const definition of selected) {
    try {
      const result = await capture(definition, { schemas });
      results.push(result);
      console.log(`PASS ${definition.id}: ${result.steps} step(s), ${result.comparison}`);
    } catch (error) {
      results.push({ case: definition.id, error: error.message });
      console.error(`FAIL ${definition.id}: ${error.message}`);
    }
  }
  await writeFile(join(outputDir, 'last-run.json'), json(results));
  console.log(`Captured ${results.filter(r => !r.error).length}/${selected.length} cases.`);
  if (results.some(r => r.error)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
