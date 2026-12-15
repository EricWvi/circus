import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

// Keep this list in sync with internal/gitenv.WithoutRepository. Global
// configuration and discovery policy still apply on both machines.
const repositoryVariables = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
  "GIT_INTERNAL_SUPER_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
]);

// Only discover the checkout. rev-parse never checks out or filters files.
function discover(cwd: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !repositoryVariables.has(key) && !/^GIT_CONFIG_(KEY|VALUE)_/.test(key)));
  return new Promise((resolve) => {
    const child = spawn("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null", "rev-parse", "--show-toplevel"], {
      cwd, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GCM_INTERACTIVE: "never", GIT_PAGER: "cat",
        GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" },
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const killGroup = () => {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      }
    };
    const stop = () => {
      killGroup();
      child.stdout.destroy();
      resolve("");
    };
    const timer = setTimeout(stop, 2_000);
    child.stdout.once("error", stop);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) stop();
      else chunks.push(chunk);
    });
    child.once("exit", killGroup);
    child.once("error", () => resolve(""));
    child.once("close", (code) => {
      clearTimeout(timer);
      const top = Buffer.concat(chunks).toString().replace(/\n$/, "");
      resolve(code === 0 && !top.includes("\n") ? top : "");
    });
  });
}

// As on the daemon, refuse a core.worktree that redirects above the nearest .git.
export async function projectDirectories(start: string): Promise<string[]> {
  try {
    const path = await discover(start);
    if (!path) return [start];
    const top = await realpath(path);
    const dirs: string[] = [];
    for (let dir = start; ; dir = dirname(dir)) {
      dirs.push(dir);
      const marker = await lstat(join(dir, ".git")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (marker) return top === dir ? dirs.reverse() : [start];
      if (dir === top || dirname(dir) === dir) break;
    }
  } catch { /* Git unavailable or directory inaccessible. */ }
  return [start];
}
