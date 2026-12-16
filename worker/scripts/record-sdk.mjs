// Record real SDK traffic using a private project and localhost Messages endpoint.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { PushQueue } from '../src/runner/push.ts';
import { startFakeApi } from '../../tests/parity/native-capture/fake-api.mjs';

const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk'))));
const model = 'claude-sonnet-4-6';
const root = resolve(import.meta.dirname, '..');
const base = join(root, '.tmp');
await mkdir(base, { recursive: true });
const scripts = {
  text: ['You said:\n\n> hello'], held: ['HELD-REPLY'], mirror: ['You said:\n\n> hello'],
  tool: [['bash', 'echo hi', 'Say hi'], 'Bash finished.'],
  merged: [['sleep', 'sleep 2', 'Wait'], 'Done with both.'],
  now: [['sleep', 'sleep 3', 'Wait'], 'Replacement answer.'],
  'interrupt-stream': ['PARTIAL-TEXT', 'Follow-up answer.'],
  'interrupt-tool': [['sleep', 'sleep 5', 'Wait'], 'Follow-up answer.'],
  'cli-turn': [['bg', 'sleep 1; echo BG', 'Background'], 'Started it in the background.', 'The background job finished.'],
  denied: [['rm', 'rm -rf ./rec-denied', 'Remove'], 'I need approval to run this Bash command.'],
  silent: ['answer to request 1'], 'silent-busy': [['sleep', 'sleep 3', 'wait'], 'done after tool (request 3)'],
};
async function record(scenario) {
  const dir = await mkdtemp(join(base, 'sdk-'));
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  const steps = [], ids = [];
  const prompt = new PushQueue();
  const controller = new AbortController();
  const sessionId = randomUUID();
  let turn = 0, results = 0, activated = false, failedAppend, attempts = 0;
  function push(content, options = {}) {
    const uuid = randomUUID();
    steps.push({ t: 'push', i: ids.length, priority: options.priority });
    ids.push(uuid);
    prompt.push({ type: 'user', message: { role: 'user', content }, session_id: '', parent_tool_use_id: null, uuid, ...options });
  }
  const fake = await startFakeApi({ model, marker: 'REC ', onError: () => controller.abort(), onTurn() {
    const action = scripts[scenario][turn++];
    if (!action) throw Error('Unexpected model turn');
    if (typeof action === 'string') return { text: action, stall: scenario === 'interrupt-stream' && turn === 1 };
    const [name, command, description] = action;
    const id = 'toolu_rec_' + name;
    const safeguards = scenario === 'denied' ? [{ type: 'dangerous_tool_use', status: { type: 'available',
      tool_uses: { [id]: { type: 'evaluated', outcome: 'flagged', explanation: 'fake classifier: destructive command' } } } }] : undefined;
    return { tool: 'Bash', id, safeguards, input: { command: denied ? 'rm -rf ' + join(dir, 'rec-denied') : command, description, ...(name === 'bg' ? { run_in_background: true } : {}) } };
  } });
  const timer = setTimeout(() => controller.abort(), 30000);
  if (scenario === 'silent') {
    push('REC first note', { shouldQuery: false });
    push('REC second note', { shouldQuery: false });
  }
  push(scenario === 'now' ? 'REC first' : 'REC hello');
  const denied = scenario === 'denied';
  const sdk = query({ prompt, options: {
    cwd, model, sessionId, abortController: controller, settingSources: [], mcpServers: {}, strictMcpConfig: true,
    env: { HOME: dir, PATH: '/usr/bin:/bin', SHELL: '/bin/bash', TMPDIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'config'),
      ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'fake', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1' },
    permissionMode: denied ? 'auto' : 'bypassPermissions', allowDangerouslySkipPermissions: !denied,
    includePartialMessages: true, sessionStoreFlush: 'eager',
    sessionStore: {
      async load() { return null; }, async listSubkeys() { return []; },
      async append({ subpath }, entries) {
        const key = JSON.stringify(entries);
        if (failedAppend !== key) steps.push({ t: 'append', subpath, entries });
        if (scenario === 'held') await wait(100);
        if (scenario === 'mirror') {
          failedAppend ??= key;
          if (failedAppend === key) { attempts++; throw Error('recorded append failure'); }
        }
      },
    },
    hooks: scenario === 'silent-busy' ? {} : { PreToolUse: [{ hooks: [async ({ hook_event_name, tool_name, tool_input, tool_use_id }) => {
      steps.push({ t: 'hook', input: { hook_event_name, tool_name, tool_input, tool_use_id } });
      return {};
    }] }] },
  } });
  try {
    for await (let m of sdk) {
      if (m.subtype === 'init') {
        if (m.claude_code_version !== pkg.claudeCodeVersion) throw Error('Wrong CLI version');
        const { type, subtype, session_id, uuid, cwd, model, permissionMode, claude_code_version, apiKeySource, output_style, user_message_uuids } = m;
        m = { type, subtype, session_id, uuid, cwd, model, permissionMode, claude_code_version, apiKeySource, output_style, user_message_uuids };
      }
      steps.push({ t: m.subtype === 'mirror_error' ? 'mirror_error_shape' : 'msg', m });
      if (!activated && (m.type === 'assistant' || (scenario === 'interrupt-stream' && m.event?.type === 'content_block_delta'))) {
        activated = true;
        if (['merged', 'now', 'silent-busy', 'interrupt-stream', 'interrupt-tool'].includes(scenario)) {
          await wait(300);
          if (scenario === 'merged') push('REC also this');
          else if (scenario === 'now') push('REC RIGHT NOW', { priority: 'now' });
          else if (scenario === 'silent-busy') { push('REC busy note', { shouldQuery: false }); push('Also: what number?'); }
          else { steps.push({ t: 'interrupt' }); await sdk.interrupt(); }
        }
      }
      if (m.type === 'result') {
        results++;
        if (scenario.startsWith('interrupt-') && results === 1) push('REC FOLLOW');
        const target = scenario === 'silent' ? 3 : ['now', 'cli-turn', 'interrupt-tool', 'interrupt-stream'].includes(scenario) ? 2 : 1;
        if (results === target) prompt.end();
      }
    }
    fake.check();
    if (turn !== scripts[scenario].length || !results || (denied && !steps.some(s => s.m?.subtype === 'permission_denied')) ||
        (scenario === 'mirror' && (attempts < 2 || !steps.some(s => s.t === 'mirror_error_shape')))) throw Error('Incomplete recording: ' + scenario);
    // Use stable replay identifiers even when the SDK splits a tool input
    // across SSE frames at a different byte on another checkout.
    if (denied) {
      const deltas = steps.map(s => s.m?.event?.delta).filter(d => d?.type === 'input_json_delta');
      const input = deltas.map(d => d.partial_json).join('').replace(join(dir, 'rec-denied'), '/tmp/rec-denied');
      let offset = 0;
      for (const [index, delta] of deltas.entries()) {
        const end = Math.floor(input.length * (index + 1) / deltas.length);
        delta.partial_json = input.slice(offset, end);
        offset = end;
      }
    }
    let json = JSON.stringify({ scenario, sdk: pkg.version, cli: pkg.claudeCodeVersion, steps });
    json = json.replaceAll(sessionId, '$SESSION').replaceAll(dir.replace(/[^a-zA-Z0-9]/g, '-'), '-work')
      .replaceAll(dir, '/work').replaceAll(root, '/repo').replaceAll('rm -rf /work/rec-denied', 'rm -rf /tmp/rec-denied')
      .replaceAll(/claude-\d+\//g, 'claude-UID/');
    json = json.replaceAll(resolve(root, '..'), '/repo');
    ids.forEach((id, i) => { json = json.replaceAll(id, '$PUSH' + i); });
    json = JSON.stringify(JSON.parse(json), (key, v) =>
      key === 'gitBranch' || key === 'branch' ? 'main' :
      typeof v === 'string' && v.length > 1024 ? v.slice(0, 160) + '…[' + v.length + ' chars]' : v, 1);
    await writeFile(join(root, 'test/fixtures/sdk', scenario + '.json'), json + '\n');
    console.log(scenario, steps.length, 'steps');
  } finally {
    clearTimeout(timer);
    prompt.end();
    try { await sdk.return(); } finally { await fake.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
}
for (const scenario of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(scripts)) await record(scenario);
