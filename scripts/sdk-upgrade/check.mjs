import { execFileSync } from 'node:child_process';
import worker from '../../worker/package.json' with { type: 'json' };
import harness from '../../tests/parity/native-capture/package.json' with { type: 'json' };

console.log('Package'.padEnd(36), 'worker'.padEnd(12), 'capture'.padEnd(12), 'npm latest');
for (const name of ['@anthropic-ai/claude-agent-sdk', '@openai/codex']) {
  let latest;
  try {
    latest = execFileSync('npm', ['view', name, 'dist-tags.latest', '--fetch-retries=1', '--cache=.tmp/npm-cache'],
      { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    latest = 'unavailable';
  }
  console.log(name.padEnd(36), worker.dependencies[name].padEnd(12), (harness.dependencies[name] ?? '-').padEnd(12), latest);
}
