import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnKeepalive } from "../../src/process.ts";

const [dir, guard, resumeDir] = process.argv.slice(2);
if (resumeDir) {
  mkdirSync(resumeDir);
  writeFileSync(join(resumeDir, "transcript"), "private");
}
const code = `
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  process.stdout.write(JSON.stringify({ cli: process.pid, descendant: child.pid }) + "\\n");
  setInterval(() => {}, 1000);
`;
const fork = spawnKeepalive(dir, {
  command: process.execPath, args: ["-e", code],
  cwd: dir, env: { ...process.env, CLAUDE_CONFIG_DIR: resumeDir }, signal: new AbortController().signal,
}, undefined, guard || undefined);
if (fork.recordError) throw fork.recordError;
fork.child.stdout.pipe(process.stdout);
