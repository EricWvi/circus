import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, test, vi, type TestContext } from "vitest";
import { readLocalMemoryIndex, truncateMemoryIndex } from "../../src/runner/memory.js";

vi.mock(import("node:fs/promises"), { spy: true });

function memoryDirectory(t: TestContext): string {
  const scratch = resolve(import.meta.dirname, "../../../.tmp");
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "memory-index-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a missing local index is empty without a warning", async (t) => {
  const warn = vi.fn();
  expect(await readLocalMemoryIndex(memoryDirectory(t), warn)).toBe("");
  expect(warn).not.toHaveBeenCalled();
});

test("ignores a lowercase index even when opening the uppercase name would succeed", async (t) => {
  const directory = memoryDirectory(t);
  const indexPath = join(directory, "MEMORY.md");
  const lowercasePath = join(directory, "memory.md");
  writeFileSync(lowercasePath, "A topic");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const warn = vi.fn();
  await vi.mocked(open).withImplementation(
    (path, flags, mode) => fs.open(path === indexPath ? lowercasePath : path, flags, mode),
    async () => {
      expect(await readLocalMemoryIndex(directory, warn)).toBe("");
      expect(warn).not.toHaveBeenCalled();
    },
  );
});

test("reads a complete local index at the byte limit", async (t) => {
  const directory = memoryDirectory(t);
  const text = "é".repeat(32 * 1024);
  writeFileSync(join(directory, "MEMORY.md"), text);
  const warn = vi.fn();
  expect(await readLocalMemoryIndex(directory, warn)).toBe(text);
  expect(warn).not.toHaveBeenCalled();
});

test.for([
  { content: Buffer.alloc(64 * 1024 + 1, "x"), reason: "the index exceeds 64 KiB" },
  { content: Uint8Array.of(0xc3, 0x28), reason: "the index is not valid UTF-8" },
  { content: Buffer.from("before\0after"), reason: "the index contains a NUL byte" },
])("discards a local index when $reason", async ({ content, reason }, t) => {
  const directory = memoryDirectory(t);
  writeFileSync(join(directory, "MEMORY.md"), content);
  const warn = vi.fn();
  expect(await readLocalMemoryIndex(directory, warn)).toBe("");
  expect(warn).toHaveBeenCalledExactlyOnceWith(reason);
});

test("refuses a symlinked local index", async (t) => {
  const directory = memoryDirectory(t);
  writeFileSync(join(directory, "topic.md"), "A topic");
  symlinkSync("topic.md", join(directory, "MEMORY.md"));
  await expect(readLocalMemoryIndex(directory, vi.fn())).rejects.toMatchObject({ code: "ELOOP" });
});

// These inputs also exercise splitIndex in web/src/lib/memory.test.ts.
describe("truncateMemoryIndex", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

  test("keeps up to 200 lines and 25000 code units, trimming the input first", () => {
    expect(truncateMemoryIndex(lines(200))).toBe(lines(200));
    expect(truncateMemoryIndex(`${lines(200)}\n`)).toBe(lines(200));
    expect(truncateMemoryIndex("")).toBe("");
    expect(truncateMemoryIndex("x".repeat(25_000))).toBe("x".repeat(25_000));
    expect(truncateMemoryIndex(`\n  \n${lines(200)}\n\n  \n\t\n`)).toBe(lines(200));
    expect(truncateMemoryIndex(`\n${lines(201)}`)).toBe(lines(200));
    expect(truncateMemoryIndex(`${"x".repeat(25_000)}\n\n \n`)).toBe("x".repeat(25_000));
  });

  test("keeps the first 200 lines, counting internal blank lines", () => {
    expect(truncateMemoryIndex(`${lines(203)}\n`)).toBe(lines(200));
    expect(truncateMemoryIndex(`a${"\n".repeat(200)}after`)).toBe(`a${"\n".repeat(199)}`);
  });

  test("excludes the final line break from the character limit", () => {
    const full = "a".repeat(249).concat("\n").repeat(99).concat("a".repeat(249), "b\n");
    expect(truncateMemoryIndex(full)).toBe(full.trim());
    const atLimit = `${"a".repeat(249).concat("\n").repeat(99)}${"a".repeat(250)}\nmore`;
    expect(truncateMemoryIndex(atLimit)).toBe(atLimit.slice(0, 25_000));
    const over = "a".repeat(249).concat("\n").repeat(99).concat("a".repeat(250), "b");
    expect(truncateMemoryIndex(over)).toBe("a".repeat(249).concat("\n").repeat(98).concat("a".repeat(249)));
    const crlf = "a".repeat(248).concat("\r\n").repeat(101);
    expect(truncateMemoryIndex(crlf)).toBe(crlf.slice(0, 100 * 250 - 1));
    expect(truncateMemoryIndex(crlf).endsWith("\r")).toBe(true);
  });

  test("counts Chinese characters as one code unit and emoji as two", () => {
    const chinese = "记".repeat(78).concat("\n").repeat(150);
    expect(truncateMemoryIndex(chinese)).toBe(chinese.trim());
    const emoji = "😀".repeat(12_000).concat("\n", "😀".repeat(1000), "\n");
    expect(truncateMemoryIndex(emoji)).toBe("😀".repeat(12_000));
  });

  test("ends before a line that crosses the limit, cutting the first line when necessary", () => {
    const head = "x".repeat(24_990);
    expect(truncateMemoryIndex(`${head}\na line that crosses the limit\nafter`)).toBe(head);
    expect(truncateMemoryIndex(`  ${"y".repeat(25_001)}\nz`)).toBe("y".repeat(25_000));
    expect(truncateMemoryIndex("y".repeat(30_000))).toBe("y".repeat(25_000));
  });

  test("cuts at whichever limit comes first", () => {
    expect(truncateMemoryIndex(`${lines(200)}\n${"y".repeat(30_000)}`)).toBe(lines(200));
    const wide = Array.from({ length: 250 }, () => "z".repeat(299)).join("\n");
    expect(truncateMemoryIndex(wide)).toBe(wide.slice(0, 83 * 300 - 1));
    const both = Array.from({ length: 220 }, () => "w".repeat(199)).join("\n");
    expect(truncateMemoryIndex(both)).toBe(both.slice(0, 125 * 200 - 1));
  });
});
