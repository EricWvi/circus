import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { findExecGuard } from "../src/process.js";
import { sweepKeepalives } from "../src/runner/keepalive.js";
import { waitFor } from "./runner/harness.js";

const host = fileURLToPath(new URL("./fixtures/keepalive-host.mjs", import.meta.url));

function running(pid: number): boolean {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !/^[ZX]$/.test(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]);
    }
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function crash(root: string, guard?: string) {
  const dir = join(root, "keepalive-crash");
  mkdirSync(dir);
  const resume = join(root, "claude-resume-crash");
  const child = spawn(process.execPath, ["--experimental-transform-types", host, dir, guard ?? "", resume], {
    env: { ...process.env, TMPDIR: root, NODE_NO_WARNINGS: "1" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const pids = Promise.race([
    once(lines, "line").then(([line]) => JSON.parse(line) as { cli: number; descendant: number }),
    exited.then(() => { throw new Error("host exited before the CLI started"); }),
  ]);
  try {
    const { cli, descendant } = await pids;
    const record = JSON.parse(readFileSync(join(dir, "process.json"), "utf8")) as { pid: number; guarded: boolean };
    expect(record).toMatchObject({ guarded: !!guard, worker: { pid: child.pid } });
    expect(running(cli)).toBe(true);
    expect(running(descendant)).toBe(true);
    child.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);
    return { dir, resume, cli, descendant, group: record.pid };
  } finally {
    lines.close();
    child.kill("SIGKILL");
  }
}

test.for(["native guard", "startup sweep"] as const)("hard-killed worker: %s clears the fork group", async (method, context) => {
  const guard = method === "native guard" ? await findExecGuard() : undefined;
  if (method === "native guard" && !guard) context.skip();
  const temp = resolve(import.meta.dirname, "../../.tmp");
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, "keepalive-host-test-"));
  let started: Awaited<ReturnType<typeof crash>> | undefined;
  try {
    started = await crash(root, guard);
    const { dir, resume, cli, descendant, group } = started;
    if (guard) {
      await waitFor(() => !running(cli) && !running(descendant) && !running(group), "exec-guard cleanup", 2_000);
    } else {
      expect(running(cli)).toBe(true);
    }
    await sweepKeepalives(root);
    expect(running(cli)).toBe(false);
    expect(running(descendant)).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(resume)).toBe(false);
  } finally {
    if (started) {
      for (const pid of [started.cli, started.descendant, started.group]) {
        try { if (running(pid)) process.kill(pid, "SIGKILL"); } catch { /* Exited. */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
