import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { ProjectContextResult_ContextFile_Scope as Scope } from "@circus/proto/circus/v1/device_pb";
import { scanMarkdown } from "../src/prompts/project-markdown.js";
import { collectProjectInstructions } from "../src/prompts/project-instructions.js";

interface Vector {
  name: string;
  cwd: string;
  home?: string;
  git?: string;
  padding?: number;
  numbered?: number;
  files: Record<string, string>;
  symlinks: Record<string, string>;
  expected: { path: string; imported_by: string; content: string; truncated: boolean; error: boolean; repeat?: number }[];
}

const repo = resolve(import.meta.dirname, "../..");
const vectors: Vector[] = JSON.parse(readFileSync(join(repo, "internal/daemon/projectcontext/testdata/vectors.json"), "utf8"));

test.for(vectors)("$name", async (vector, t) => {
  mkdirSync(join(repo, ".tmp"), { recursive: true });
  const root = mkdtempSync(join(repo, ".tmp/instructions-"));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, vector.cwd);
  mkdirSync(cwd, { recursive: true });
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  if (vector.git) execFileSync("git", ["init", "--quiet", "--template=", join(root, vector.git)]);
  const imports = Array.from({ length: vector.numbered ?? 0 }, (_, i) => {
    writeFileSync(join(cwd, String(i + 1)), "");
    return "@" + (i + 1);
  }).join(" ");
  const expand = (text: string) => text.replaceAll("{root}", root).replaceAll("{256KiB}", "x".repeat(256 * 1024))
    .replaceAll("{padding}", "x".repeat(vector.padding ?? 0)).replaceAll("{imports}", imports);
  for (const [name, content] of Object.entries(vector.files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), expand(content));
  }
  for (const [name, target] of Object.entries(vector.symlinks)) symlinkSync(target, join(root, name));
  const files = await collectProjectInstructions(cwd, join(root, vector.home ?? vector.cwd));
  const expected = vector.expected.flatMap(({ repeat, path, content, ...rest }) =>
    Array.from({ length: repeat ?? 1 }, (_, i) => ({ ...rest, path: path.replace("{i}", String(i + 1)), content: expand(content) })));
  expect(files.map(({ scope, path, importedBy, content, truncated, error }) => {
    expect(scope).toBe(Scope.PROJECT);
    return { path: relative(root, path), imported_by: importedBy && relative(root, importedBy), content, truncated, error: !!error };
  })).toEqual(expected);
});

test.for(["[", "[x]("])("scans 256 KiB of unclosed %s markers in linear time", (marker) => {
  const size = 256 * 1024;
  const text = marker.repeat((size - 4) / marker.length) + " @ok";
  const start = performance.now();
  const result = scanMarkdown(text, size, true);
  expect(performance.now() - start).toBeLessThan(500);
  expect(result).toEqual({ content: text, imports: ["ok"] });
});

test("Git discovery ignores the caller's checkout and rejects a redirected worktree", async (t) => {
  mkdirSync(join(repo, ".tmp"), { recursive: true });
  const root = mkdtempSync(join(repo, ".tmp/instructions-"));
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const checkout = join(root, "repo");
  const start = join(checkout, "app");
  mkdirSync(start, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--template=", checkout]);
  writeFileSync(join(root, "CLAUDE.md"), "outside");
  writeFileSync(join(checkout, "CLAUDE.md"), "inside");
  writeFileSync(join(start, "CLAUDE.md"), "start");
  vi.stubEnv("GIT_DIR", join(root, "unrelated"));
  const contents = async () => (await collectProjectInstructions(start, root)).map((file) => file.content);
  expect(await contents()).toEqual(["inside", "start"]);
  execFileSync("git", ["config", "--file", join(checkout, ".git/config"), "core.worktree", root]);
  expect(await contents()).toEqual(["start"]);
});

test("discovery preserves Git policy while removing inherited repository and indexed config variables", async (t) => {
  const root = mkdtempSync(join(repo, ".tmp/instructions-"));
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const start = join(root, "app");
  mkdirSync(join(root, ".git"));
  mkdirSync(start);
  writeFileSync(join(root, "CLAUDE.md"), "top");
  writeFileSync(join(root, "git"), `#!/bin/sh
[ "$GIT_CONFIG_GLOBAL" = custom ] && [ "$GIT_DISCOVERY_ACROSS_FILESYSTEM" = 1 ] &&
[ -z "$GIT_DIR$GIT_CONFIG_COUNT$GIT_CONFIG_KEY_0$GIT_CONFIG_VALUE_0" ] && pwd -P | /usr/bin/sed 's:/app$::'
`, { mode: 0o700 });
  vi.stubEnv("PATH", root);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "custom");
  vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", "1");
  for (const name of ["GIT_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) vi.stubEnv(name, "bad");
  expect((await collectProjectInstructions(start, root)).map((f) => f.content)).toEqual(["top"]);
});
