import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/sdk-surface.mjs", import.meta.url));
const SURFACE = fileURLToPath(new URL("../sdk-surface.generated.md", import.meta.url));
const REGENERATE = "npm -w @circus/worker run sdk-surface";
/** A hung generator (or the compiler process it talks to) is killed with its whole process group. */
const GENERATOR_TIMEOUT_MS = 30_000;

/** Runs the generator in its own process group; on timeout kills the group (the compiler too). */
function generate(): Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, "--stdout"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, GENERATOR_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, signal, timedOut });
    });
  });
}

// An SDK bump fails here until the snapshot is regenerated and its diff is
// committed with the bump (docs/agents/sdk-upgrade.md).
test("the committed SDK API surface matches the installed SDK", async () => {
  const run = await generate();
  if (run.timedOut) {
    expect.fail(`the generator (${SCRIPT}) did not finish within ${GENERATOR_TIMEOUT_MS / 1000} s; its process group was killed`);
  }
  if (run.code !== 0) expect.fail(`the generator failed (exit ${run.code ?? run.signal}): ${run.stderr.slice(-2000)}`);
  let text: string;
  try {
    text = readFileSync(SURFACE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return expect.fail(`worker/sdk-surface.generated.md is missing: run \`${REGENERATE}\` and commit it`);
  }
  const fresh = run.stdout.split("\n");
  const committed = text.split("\n");
  const line = fresh.findIndex((text, i) => text !== committed[i]);
  if (line >= 0 || fresh.length !== committed.length) {
    const at = line >= 0 ? line : Math.min(fresh.length, committed.length);
    expect.fail(`worker/sdk-surface.generated.md is stale (first difference at line ${at + 1}: ` +
      `${JSON.stringify(committed[at]?.slice(0, 160))} should be ${JSON.stringify(fresh[at]?.slice(0, 160))}); ` +
      `run \`${REGENERATE}\` and commit its diff`);
  }
}, GENERATOR_TIMEOUT_MS + 10_000);
