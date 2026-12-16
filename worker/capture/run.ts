import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { join, resolve } from "node:path";
import { compare, readCapture, render } from "./output.ts";

const base = resolve(process.env.CIRCUS_CAPTURE_OUT ?? ".tmp/prompt-capture");
const token = process.env.CIRCUS_CAPTURE_CLAUDE_TOKEN;
delete process.env.CIRCUS_CAPTURE_CLAUDE_TOKEN;

function capture(name: string) {
  const dir = join(base, name);
  mkdirSync(dir);
  console.log("Capture", name);
  execFileSync("vitest", ["run", "--config", "capture/vitest.config.ts"], {
    stdio: "inherit", env: { ...process.env, TMPDIR: resolve(".tmp"), CAPTURE_OUT: dir },
  });
  render(dir);
  return dir;
}

// Replay only the two local first requests. The credential stays in this
// process and never enters the fixtures, runner logs or captured headers.
async function measure(dir: string, name: string, credential: string) {
  const { requests: [request] } = readCapture(join(dir, name + ".json"));
  const headers = new Headers(request.headers);
  for (const key of ["connection", "host", "content-length", "accept-encoding"]) headers.delete(key);
  headers.set("authorization", "Bearer " + credential);
  const response = await fetch("https://api.anthropic.com/v1/messages?beta=true", {
    method: "POST", headers, body: JSON.stringify(request.body), redirect: "error", signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`API returned HTTP ${response.status}`);
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type !== "message_start") continue;
    const { input_tokens, cache_creation_input_tokens = 0, cache_read_input_tokens = 0 } = event.message.usage;
    const total = input_tokens + cache_creation_input_tokens + cache_read_input_tokens;
    const usage = { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, total };
    writeFileSync(join(dir, name + ".usage.json"), JSON.stringify(usage, null, 2));
    console.log(name, total, "input tokens including cache");
    return;
  }
  throw new Error("Missing message_start");
}

const args = process.argv.slice(2);
if (args.length === 3 && args[0] === "--compare") {
  for (const id of args.slice(1)) {
    if (!existsSync(join(base, id))) {
      console.error("Missing prompt directory " + join(base, id) + ". Run npm -w worker run capture first.");
      process.exit(1);
    }
  }
  try {
    compare(join(base, args[1]), join(base, args[2]));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("Cannot compare incomplete prompt captures. " + reason.replace(/[\r\n]+/g, " "));
    process.exitCode = 1;
  }
} else if (!args.length) {
  mkdirSync(resolve(".tmp"), { recursive: true });
  mkdirSync(base, { recursive: true });
  execFileSync("npm", ["-w", "@circus/proto", "run", "build"], { stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/agent-manifest.mjs"], { stdio: "inherit" });
  const run = new Date().toISOString().replaceAll(":", "-");
  const first = capture(run);
  const second = capture(run + "-repeat");
  const changed = compare(first, second);
  console.log("Normalized double run:", changed ? "FAIL" : "PASS");
  if (changed) process.exitCode = 1;
  if (token) {
    setGlobalProxyFromEnv();
    for (const name of ["claude-main", "claude-agent"]) {
      await measure(first, name, token).catch(() => { throw new Error(`Could not measure ${name}. Check OAuth and proxy settings.`); });
    }
  }
} else {
  throw new Error("Usage: npm -w worker run capture [-- --compare <runA> <runB>]");
}
