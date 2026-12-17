import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { LibraryDeviceError_Code as DeviceCode } from "@circus/proto/circus/v1/daemon_link_pb";
import { ApprovalKind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  LibraryReplySchema, LibraryReply_Rejected_Code as Code, ReportTurn_Phase, SessionReply_Inputs_Input_Kind as InputKind,
  SessionReply_IdentitySchema, SessionState_GrantSchema, WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi, type TestContext } from "vitest";
import type { LibraryLink, LibraryOp } from "../src/link/index.js";
import { UPLOAD_TOOL } from "../src/library/contract.js";
import { mountClaudeTools } from "../src/library/claude.js";
import { LibraryTools } from "../src/library/index.js";
import { uploadSubject } from "../src/library/upload-approval.js";
import { LIBRARY_CHUNK_BYTES as CHUNK } from "../src/wire/codec.js";
import { Harness, waitFor } from "./runner/harness.js";
import { fixture, type Step } from "./runner/replay.js";

const sessionId = "session-using-library";
const devicePath = "/device/work/.circus/library/lib_example";
const uploadPath = "/device/work/result.txt";
const fingerprint = "a".repeat(64);
const item = (id: string, name: string, bytes: number, files = 1, folder = false) => ({
  itemId: id, name, kind: folder ? 2 : 1, sizeBytes: BigInt(bytes), fileCount: files, createdAtUnixMs: 1234n,
});
const entry = (name: string, path: string, bytes: number, directory = false) => ({ name, path, sizeBytes: BigInt(bytes), directory });
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
const callText = ({ content }: CallToolResult) => content.filter((block) => block.type === "text").map((block) => block.text).join("\n");

type Reply = MessageInitShape<typeof LibraryReplySchema>["result"];
type Handler = (op: LibraryOp) => Reply | Promise<Reply>;
const ok = { case: "ok", value: {} } as const satisfies Reply;
const notFound = { case: "rejected", value: { code: Code.NOT_FOUND, message: "The Library item or path was not found." } } as const;
const downloaded = (path: string, bytes: number, files = 1): Reply =>
  ({ case: "downloaded", value: { devicePath: path, sizeBytes: BigInt(bytes), fileCount: files } });
const scanned = (scanFingerprint = fingerprint, kind = 1): Reply =>
  ({ case: "scanned", value: { devicePath: uploadPath, kind, fileCount: 1, sizeBytes: 5n, fingerprint: scanFingerprint } });
function chunk(op: LibraryOp, data: Buffer): Reply {
  if (op.case !== "readChunk") throw new Error(`Unexpected ${op.case}`);
  const offset = Number(op.value.offset);
  expect(op.value.length).toBeLessThanOrEqual(CHUNK);
  return { case: "chunk", value: {
    data: data.subarray(offset, offset + op.value.length), sizeBytes: BigInt(data.length),
  } };
}
function reading(id: string, name: string, data: Buffer): Handler {
  return (op) => {
    if (op.case === "getItem") return { case: "item", value: item(id, name, data.length) };
    if (op.case === "downloadToDevice") return downloaded(devicePath, data.length);
    return chunk(op, data);
  };
}

async function connectTools(t: TestContext, server: ReturnType<typeof mountClaudeTools>) {
  const [consumer, provider] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "worker-test", version: "1" });
  await server.instance.connect(provider);
  await mcp.connect(consumer);
  t.onTestFinished(() => mcp.close());
  return async (name: string, args: Record<string, unknown> = {}) =>
    await mcp.callTool({ name, arguments: args }) as CallToolResult;
}

function fakeLibrary(handler: Handler, session = sessionId) {
  const requests: LibraryOp[] = [];
  const link: LibraryLink = {
    async libraryConnection() {
      return { frameBytes: 256 << 10, async request(id, epoch, op) {
        expect(id).toBe(session);
        expect(epoch).toBe(1n);
        requests.push(op);
        return create(LibraryReplySchema, { result: await handler(op) });
      } };
    },
  };
  return { link, requests };
}

async function setup(t: TestContext, handler: Handler) {
  const fake = fakeLibrary(handler);
  const tools = new LibraryTools(fake.link, sessionId, 1n, new AbortController().signal);
  return { ...fake, tools, call: await connectTools(t, mountClaudeTools(tools.definitions)) };
}

test("Library list pages and percent-encodes each folder link segment", async (t) => {
  const { call, requests } = await setup(t, (op) => {
    if (op.case === "listItems") {
      return op.value.pageToken === "next+page/1"
        ? { case: "items", value: { items: [item("lib_two", "two.txt", 2)] } }
        : { case: "items", value: { items: [item("lib_one", "one", 7, 2, true)], nextPageToken: "next+page/1" } };
    }
    if (op.case === "listFolder") return { case: "entries", value: { entries: [entry("图 !.txt", "a b/图 !.txt", 7)] } };
    return notFound;
  });
  const first = callText(await call("library_list"));
  expect(first).toContain("[one](circus://library/lib_one)");
  expect(first).toContain("folder, 7 bytes, uploaded 1970");
  expect(first).toContain("Next page token: next+page/1");
  expect(callText(await call("library_list", { page_token: "next+page/1" }))).toContain("[two.txt](circus://library/lib_two)");
  expect(callText(await call("library_list", { item_id: "lib_one", path: "a b" })))
    .toContain("[图 !.txt](circus://library/lib_one/a%20b/%E5%9B%BE%20%21.txt)");
  expect(requests).toMatchObject([
    { case: "listItems", value: { pageToken: "" } }, { case: "listItems", value: { pageToken: "next+page/1" } },
    { case: "listFolder", value: { itemId: "lib_one", path: "a b", pageToken: "" } },
  ]);
});

test("Library list and approved upload work when the device cannot prepare .circus", async (t) => {
  const record = item("lib_ready", "ready.txt", 5);
  const blocked = { case: "deviceFailed", value: { code: DeviceCode.IO, message: 'prepare "/device/work/.circus": not a private directory' } } as const;
  const { link, requests } = fakeLibrary((op) => {
    if (op.case === "listItems") return { case: "items", value: { items: [record] } };
    if (op.case === "scanDeviceUpload") return scanned();
    if (op.case === "uploadFromDevice" || op.case === "getItem") return { case: "item", value: record };
    if (op.case === "downloadToDevice") return blocked;
    throw new Error(`Unexpected ${op.case}`);
  });
  const preparation = vi.fn(async () => "The device could not prepare the Library workspace.");
  const tools = new LibraryTools(link, sessionId, 1n, new AbortController().signal, preparation);
  const call = await connectTools(t, mountClaudeTools(tools.definitions));
  const list = await call("library_list");
  expect(list.isError).toBeUndefined();
  expect(callText(list)).toContain("[ready.txt](circus://library/lib_ready)");
  const input = { path: "result.txt" };
  tools.permit(input, await tools.prepare(input));
  const upload = await call("library_upload", input);
  expect(upload.isError).toBeUndefined();
  expect(callText(upload)).toBe("Created a new Library item [ready.txt](circus://library/lib_ready).");
  expect(preparation).not.toHaveBeenCalled();

  const read = await call("library_read", { item_id: record.itemId });
  expect(read.isError).toBe(true);
  expect(callText(read)).toContain(".circus");
  expect(callText(read)).toContain("The device could not prepare the Library workspace.");
  expect(preparation).toHaveBeenCalledTimes(1);
  expect(requests.map((op) => op.case)).toEqual(["listItems", "scanDeviceUpload", "uploadFromDevice", "getItem", "downloadToDevice"]);
});

test("Library read downloads the text to the device and applies the range only to inline lines", async (t) => {
  const data = Buffer.from("first\r\nsecond\r\nthird\n");
  const { call, requests } = await setup(t, reading("lib_example", "text.txt", data));
  const result = await call("library_read", { item_id: "lib_example", offset: 2, limit: 1 });
  expect(result.isError).toBeUndefined();
  expect(callText(result)).toBe(
    `Library copy is available at "${devicePath}" (${data.length} bytes). It is a read-only copy of ` +
    '[text.txt](circus://library/lib_example) (Library item lib_example). Do not modify it. ' +
    'You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".\n\n2\tsecond',
  );
  expect(requests).toMatchObject([
    { case: "getItem", value: { itemId: "lib_example" } },
    { case: "downloadToDevice", value: { itemId: "lib_example", path: "" } },
    { case: "readChunk", value: { itemId: "lib_example", path: "", offset: 0n, length: data.length } },
  ]);
  expect(callText(await call("library_read", { item_id: "lib_example", offset: 6 }))).toContain("Offset 6 is beyond the end");
});

for (const [signature, mimeType] of [
  [Buffer.from("89504e470d0a1a0a", "hex"), "image/png"],
  [Buffer.from("ffd8ff", "hex"), "image/jpeg"], [Buffer.from("GIF89a"), "image/gif"],
  [Buffer.from("RIFF0000WEBP"), "image/webp"],
] as const) test(`Library read inlines ${mimeType} from multiple chunks`, async (t) => {
  const data = Buffer.concat([signature, Buffer.alloc(CHUNK * 2)]);
  const { call, requests } = await setup(t, reading("lib_example", "no-extension", data));
  const result = await call("library_read", { item_id: "lib_example", offset: 999, limit: 1 });
  expect(result.isError).toBeUndefined();
  expect(callText(result)).toContain(devicePath);
  expect(result.content[1]).toEqual({ type: "image", mimeType, data: data.toString("base64") });
  expect(requests.slice(1)).toMatchObject([
    { case: "downloadToDevice" },
    ...[0, CHUNK, CHUNK * 2].map((offset) => ({ case: "readChunk", value: { offset: BigInt(offset) } })),
  ]);
});

test("Library read keeps an oversized image on the device", async (t) => {
  const data = Buffer.alloc((5 << 20) + 1);
  data.write("GIF87a");
  const { call, requests } = await setup(t, reading("lib_example", "image.gif", data));
  const result = await call("library_read", { item_id: "lib_example" });
  expect(result.content).toHaveLength(1);
  expect(callText(result)).toContain("exceeds the 5 MiB inline limit");
  expect(callText(result)).toContain(devicePath);
  expect(requests.map((op) => op.case)).toEqual(["getItem", "downloadToDevice", "readChunk"]);
});

test("Library read gives only the copy and a note for other file types", async (t) => {
  const { call } = await setup(t, reading("lib_example", "report.pdf", Buffer.from("%PDF-1.7\ntext")));
  const result = await call("library_read", { item_id: "lib_example" });
  expect(result.content).toHaveLength(1);
  expect(callText(result)).toContain(devicePath);
  expect(callText(result)).toContain("This file type is available from the local copy.");
  expect(callText(result)).not.toContain("%PDF");
});

test("Library read bounds default text and reports a line that cannot fit inline", async (t) => {
  const data = Buffer.from("short line\n" + "x".repeat(300 << 10));
  const { call, requests } = await setup(t, reading("lib_example", "long.txt", data));
  const result = callText(await call("library_read", { item_id: "lib_example" }));
  expect(result).toContain("1\tshort line");
  expect(result).toContain("Read the rest from that copy with your file tools");
  expect(callText(await call("library_read", { item_id: "lib_example", offset: 2 }))).toContain("Line 2 is too long");
  expect(requests.map((op) => op.case)).toEqual([
    "getItem", "downloadToDevice", "readChunk", "getItem", "downloadToDevice", "readChunk",
  ]);
});

for (const offset of [256, 258]) test(`Library bounds ReadChunk to the first 256 KiB with text offset ${offset}`, async (t) => {
  const window = 256 << 10;
  const lines = Buffer.from(("a".repeat(1023) + "\n").repeat(255) + "last complete line\n");
  // The last byte in the window is the first byte of a multibyte character.
  const partial = Buffer.alloc(window - lines.length - 1, "x");
  const data = Buffer.concat([lines, partial, Buffer.from("🐈\nOUTSIDE THE WINDOW\n")]);
  const { call, requests } = await setup(t, reading("lib_example", "log.txt", data));
  const result = await call("library_read", { item_id: "lib_example", offset, limit: 3 });
  expect(result.isError).toBeUndefined();
  const shown = callText(result);
  if (offset === 256) expect(shown).toContain("256\tlast complete line");
  else expect(shown).not.toMatch(/\n\d+\t/);
  expect(shown).not.toMatch(/257\t|OUTSIDE THE WINDOW|Binary data|beyond the end|\ufffd/);
  expect(shown).toContain("Inline text is limited to the first 256 KiB.");
  expect(shown).toContain(`The device copy at "${devicePath}" is complete. Read the rest from that copy with your file tools`);
  expect(requests.filter((op) => op.case === "readChunk").map(({ value }) => [value.offset, value.length]))
    .toEqual([[0n, CHUNK], [BigInt(CHUNK), window - CHUNK]]);
});

for (const [label, bytes] of [["NUL", [0]], ["invalid UTF-8", [0xc3, 0x28]], ["incomplete UTF-8 at EOF", [0xe2, 0x82]]] as const) {
  test(`Library text preview stops at later ${label} across chunks`, async (t) => {
    const prefix = Buffer.from(("a".repeat(1023) + "\n").repeat(193));
    const suffix = label === "incomplete UTF-8 at EOF" ? "" : "\nnot shown";
    const data = Buffer.concat([prefix, Buffer.from("valid line 🐈\n"), Buffer.from(bytes), Buffer.from(suffix)]);
    const { call } = await setup(t, reading("lib_example", "text.txt", data));
    const result = await call("library_read", { item_id: "lib_example", offset: 194, limit: 4 });
    expect(result.isError).toBeUndefined();
    expect(callText(result)).toContain("194\tvalid line 🐈");
    expect(callText(result)).toContain("Binary data starts at line 195");
    expect(callText(result)).not.toContain("not shown");
    expect(callText(result)).not.toContain("\ufffd");
  });
}

test("Library read gives folders and directories a path and inlines a file found on a later folder page", async (t) => {
  const data = Buffer.from("Hello\n");
  const { call, requests } = await setup(t, (op) => {
    switch (op.case) {
      case "getItem": return { case: "item", value: item("lib_example", "bundle", 12, 2, true) };
      case "downloadToDevice": return downloaded(devicePath + (op.value.path ? "/" + op.value.path : ""), 6);
      case "listFolder": {
        if (op.value.path === "") return { case: "entries", value: { entries: [entry("sub", "sub", 6, true)] } };
        if (!op.value.pageToken) return { case: "entries", value: { entries: [entry("other", "sub/other", 6)], nextPageToken: "next" } };
        return { case: "entries", value: { entries: [entry("text", "sub/text", 6)] } };
      }
      default: return chunk(op, data);
    }
  });
  const folder = await call("library_read", { item_id: "lib_example" });
  expect(callText(folder)).toContain(`"${devicePath}"`);
  expect(requests.map((op) => op.case)).toEqual(["getItem", "downloadToDevice"]);
  const directory = await call("library_read", { item_id: "lib_example", path: "sub" });
  expect(callText(directory)).toContain(`"${devicePath}/sub"`);
  expect(requests.map((op) => op.case)).toEqual(["getItem", "downloadToDevice", "getItem", "downloadToDevice", "listFolder"]);
  const file = await call("library_read", { item_id: "lib_example", path: "sub/text" });
  expect(callText(file)).toContain(`"${devicePath}/sub/text"`);
  expect(callText(file)).toContain("1\tHello");
  expect(requests.slice(5)).toMatchObject([
    { case: "getItem" }, { case: "downloadToDevice", value: { path: "sub/text" } },
    { case: "listFolder", value: { path: "sub", pageToken: "" } },
    { case: "listFolder", value: { path: "sub", pageToken: "next" } },
    { case: "readChunk", value: { path: "sub/text" } },
  ]);
});

const deviceMessages: Record<DeviceCode, RegExp> = {
  [DeviceCode.UNSPECIFIED]: /could not complete.*try again later/,
  [DeviceCode.INVALID]: /The device rejected the transfer request\.$/,
  [DeviceCode.BUSY]: /device is busy.*try again later/i,
  [DeviceCode.SHUTTING_DOWN]: /shutting down.*when it is connected/,
  [DeviceCode.CANCELED]: /canceled.*if it is still needed/,
  [DeviceCode.REFUSED]: /refused the device's transfer\.$/,
  [DeviceCode.NOT_FOUND]: /Library path or device working directory was not found.*folder path with library_list.*Ask the user to check the working directory/i,
  [DeviceCode.NOT_REGULAR]: /symbolic link or special file.*choose a regular file/i,
  [DeviceCode.TOO_LARGE]: /transfer exceeds a size or count limit\.$/i,
  [DeviceCode.INVALID_NAME]: /name is invalid.*rename it/i,
  [DeviceCode.CHANGED]: /changed since the user approved it.*ask for approval/i,
  [DeviceCode.NO_SPACE]: /insufficient disk space.*ask the user to free space/i,
  [DeviceCode.NAME_CONFLICT]: /same name on the device.*choose a single file/i,
  [DeviceCode.CORRUPT]: /copy did not match.*try again later/i,
  [DeviceCode.IO]: /could not read or write.*check permissions/i,
};
const rejectionMessages: Record<Code, RegExp> = {
  [Code.UNSPECIFIED]: /rejected\.$/,
  [Code.INVALID]: /rejected.*check the item ID and path with library_list/i,
  [Code.NOT_FOUND]: /rejected.*choose an existing path/,
  [Code.UNAVAILABLE]: /rejected.*retry shortly/i,
  [Code.LIMIT]: /rejected.*retry shortly/i,
  [Code.QUOTA]: /rejected.*Upload less or ask the user to free storage/,
  [Code.TOO_LARGE]: /rejected\.$/,
  [Code.DELETING]: /rejected\.$/,
  [Code.DEVICE_UNAVAILABLE]: /rejected.*Ask the user to check the device/,
  [Code.CANCELED]: /rejected.*if it is still needed/,
  [Code.USER_LIMIT]: /rejected.*try again after another upload finishes/i,
};

for (const [code, message] of Object.entries(deviceMessages)) test(`Library names the path and gives recovery advice for device ${DeviceCode[+code]}`, async (t) => {
  const { call } = await setup(t, (op) => op.case === "getItem"
    ? { case: "item", value: item("lib_example", "folder", 6, 1, true) }
    : { case: "deviceFailed", value: { code: +code } });
  const result = await call("library_read", { item_id: "lib_example", path: "nested/file" });
  expect(result.isError).toBe(true);
  expect(callText(result)).toContain("lib_example/nested/file");
  expect(callText(result)).toMatch(message);
  expect(callText(result)).not.toContain("CODE_");
});

for (const [code, message] of Object.entries(rejectionMessages)) test(`Library names the path and gives recovery advice for rejection ${Code[+code]}`, async (t) => {
  if (+code === Code.LIMIT) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    t.onTestFinished(() => { vi.useRealTimers(); });
  }
  const { call } = await setup(t, (op) => op.case === "getItem"
    ? { case: "item", value: item("lib_example", "folder", 6, 1, true) }
    : { case: "rejected", value: { code: +code } });
  const pending = call("library_read", { item_id: "lib_example", path: "nested/file" });
  if (+code === Code.LIMIT) await vi.advanceTimersByTimeAsync(31_000);
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(callText(result)).toContain("lib_example/nested/file");
  expect(callText(result)).toMatch(message);
  expect(callText(result)).not.toContain("CODE_");
});

test("Library reports a fenced lease without exposing protocol text", async (t) => {
  const { call } = await setup(t, () => ({ case: "fenced", value: { epoch: 2n } }));
  const result = await call("library_read", { item_id: "lib_example", path: "nested/file" });
  expect(result.isError).toBe(true);
  expect(callText(result)).toMatch(/lib_example\/nested\/file.*session lease was lost.*Do not retry this request in this turn.*check whether it took effect before repeating it/);
});

test("Library reports the failing entry from a device diagnostic", async (t) => {
  const { call } = await setup(t, (op) => op.case === "getItem"
    ? { case: "item", value: item("lib_example", "folder", 6, 1, true) }
    : { case: "deviceFailed", value: { code: DeviceCode.IO, message: "Permission denied for nested/private.txt" } });
  const result = await call("library_read", { item_id: "lib_example" });
  expect(result.isError).toBe(true);
  expect(callText(result)).toMatch(/lib_example.*Permission denied for nested\/private\.txt.*check permissions/i);
});

test("Library rejects invalid item IDs, traversal and overlong UTF-8 paths before requests", async (t) => {
  const { call, requests } = await setup(t, () => notFound);
  for (const input of [
    { item_id: "lib_../x" }, { item_id: "lib_ok\n" }, { item_id: "lib_ok", path: "a/../b" }, { item_id: "lib_ok", path: "/absolute" },
    { item_id: "lib_ok", path: Array(7).fill("é".repeat(100)).join("/") },
  ]) {
    expect((await call("library_read", input)).isError).toBe(true);
  }
  expect(requests).toHaveLength(0);
});

const inputId = "00000000-0000-4000-8000-000000000001";
const approvalId = "00000000-0000-4000-8000-000000000002";
const uploadInput = { path: "result.txt", name: "new.txt" };
const uploadModes = ["default", "acceptEdits", "bypassPermissions", "dontAsk", "auto"] as const;

function uploadHook(id: string, callback: (result: HookJSONOutput) => void): Step[] {
  return [{
    t: "msg",
    m: {
      type: "assistant", parent_tool_use_id: null, session_id: "$SESSION", uuid: crypto.randomUUID(),
      message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude",
        content: [{ type: "tool_use", id, name: UPLOAD_TOOL, input: uploadInput }] },
    },
  }, {
    t: "call",
    fn: async (query) => {
      const hooks = query.options.hooks?.PreToolUse?.filter((hook) => !hook.matcher || new RegExp(hook.matcher).test(UPLOAD_TOOL));
      for (const match of hooks ?? []) {
        for (const hook of match.hooks) {
          callback(await hook({
            hook_event_name: "PreToolUse", tool_name: UPLOAD_TOOL, tool_input: uploadInput, tool_use_id: id,
            session_id: query.sessionId, transcript_path: "", cwd: query.options.cwd!, mcp_server: { name: "circus", source: "sdk" },
          }, id, { signal: new AbortController().signal }));
        }
      }
    },
  }];
}

function recordedTurn(middle: Step[]): Step[] {
  return fixture("denied").steps.flatMap((step) => {
    if (step.t === "hook") return middle;
    if (step.t === "msg" && (step.m.type === "assistant" || step.m.subtype === "permission_denied")) return [];
    if (step.t === "msg" && step.m.type === "result") {
      return [{ t: "msg", m: { ...step.m, permission_denials: [
        { tool_name: UPLOAD_TOOL, tool_use_id: "toolu_upload", tool_input: uploadInput },
      ] } }];
    }
    return [step];
  });
}

const turnsEnded = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED);
test("Library tools and their four rules appear next to the ledger in the CLI preset", async (t) => {
  const h = new Harness([fixture("text").steps], {
    lease: (lease) => { lease.ledgerPath = "/test/ledger"; },
  });
  h.link.addInput({ inputId, text: "hello" });
  t.onTestFinished(async () => { h.runner?.shutdown(); await h.done; await rm(h.cwd, { recursive: true, force: true }); });
  await h.start();
  await waitFor(() => h.query !== undefined, "the CLI");
  expect(h.query.options.mcpServers?.circus).toMatchObject({ type: "sdk", name: "circus" });
  const prompt = h.query.options.systemPrompt;
  expect(prompt).toMatchObject({ type: "preset", preset: "claude_code" });
  const append = typeof prompt === "object" && !Array.isArray(prompt) && prompt.type === "preset" ? prompt.append : undefined;
  for (const fragment of [
    "/test/ledger", "# Library", "circus://library/<item_id>", "when referring to Library items in replies", "mcp__circus__library_list",
    "mcp__circus__library_read", UPLOAD_TOOL, "are read-only. Do not modify them", ".circus/library/", "always creates a new item",
    "do not belong in the project, such as converted files or reports, under `.circus/local/`", "approval card with the path, file count, size and name",
  ]) expect(append).toContain(fragment);
});

test("Library approval clips only the displayed path and binds the full summary and fingerprint", () => {
  const path = "/begin/" + 'é"\\'.repeat(400) + "/end.txt";
  const summary = { path, kind: "file", files: 1, bytes: 17, name: "end.txt" } as const;
  const plan = { ...summary, devicePath: path, fingerprint };
  const subject = uploadSubject(plan);
  expect(Buffer.byteLength(subject.display)).toBeLessThanOrEqual(1024);
  expect(JSON.parse(subject.display)).toEqual({ ...summary, path: expect.stringMatching(/^\/begin\/.*….*\/end\.txt$/) });
  expect(subject.matchKey).toBe(hash(JSON.stringify(summary) + "\n" + fingerprint));
  expect(uploadSubject({ ...plan, fingerprint: "b".repeat(64) }).matchKey).not.toBe(subject.matchKey);
});

function closeRunner(t: TestContext, h: Harness) {
  t.onTestFinished(async () => { h.runner?.shutdown(); await h.done; await rm(h.cwd, { recursive: true, force: true }); });
}

for (const mode of uploadModes) test(`Library upload requests approval in ${mode} even with a remembered grant and the turn continues`, async (t) => {
  const results: HookJSONOutput[] = [];
  const { link, requests } = fakeLibrary((op) => op.case === "prepareDevice" ? ok : scanned(), "sess-1");
  const h = new Harness([recordedTurn(uploadHook("toolu_upload", (result) => results.push(result)))], {
    lease: (lease) => {
      lease.config!.permissionMode = mode;
      lease.identity = create(SessionReply_IdentitySchema, { sessionName: "main-session", userName: "Alex" });
    },
    deps: { libraryLink: link },
  });
  closeRunner(t, h);
  const display = JSON.stringify({ path: uploadPath, kind: "file", files: 1, bytes: 5, name: "new.txt" });
  const matchKey = hash(display + "\n" + fingerprint);
  const unrelated = crypto.randomUUID();
  h.link.grant(UPLOAD_TOOL, matchKey, "box", unrelated);
  h.link.lease.state!.grants.push(create(SessionState_GrantSchema, { tool: UPLOAD_TOOL, matchKey, device: "box", inputId: unrelated }));
  h.link.addInput({ inputId, kind: InputKind.APPROVAL, text: "An unrelated approval arrived." });
  await h.start();
  await waitFor(() => turnsEnded(h).length === 1, "turn ending after upload denial");
  expect(h.query.options.permissionMode).toBe(mode);
  expect(h.query.options.allowedTools).toEqual(["mcp__circus__library_list", "mcp__circus__library_read"]);
  expect(results).toContainEqual({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Upload denied pending user approval. This call was sent to the user for approval. Do not retry it until approved."),
  } });
  expect(turnsEnded(h)[0].outcome).toBe(TurnOutcome.COMPLETED);
  expect(h.link.ops("consumeGrant")).toHaveLength(0);
  expect(h.link.approvals).toEqual([expect.objectContaining({
    kind: ApprovalKind.TOOL, tool: UPLOAD_TOOL, toolUseId: "toolu_upload", device: "box", matchKey, display,
  })]);
  expect(requests).toMatchObject([{ case: "prepareDevice" }, { case: "scanDeviceUpload", value: { path: uploadInput.path } }]);
  expect(existsSync(join(h.cwd, ".circus"))).toBe(false);
});

for (const outcome of ["uploaded", "changed", "denied", "new fingerprint", "preparation failed"] as const) {
  test(`Library upload approval retry: ${outcome}`, async (t) => {
    let scanFingerprint = fingerprint;
    const { link, requests } = fakeLibrary((op) => {
      if (op.case === "prepareDevice") return outcome === "preparation failed"
        ? { case: "rejected", value: { code: Code.DEVICE_UNAVAILABLE, message: "The device is unavailable." } } : ok;
      if (op.case === "scanDeviceUpload") return scanned(scanFingerprint, 2);
      if (op.case !== "uploadFromDevice") throw new Error(`Unexpected ${op.case}`);
      if (outcome === "changed") return { case: "deviceFailed", value: { code: DeviceCode.CHANGED } };
      return { case: "item", value: { ...item("lib_retry", "new.txt", 5), sourceSessionId: "sess-1" } };
    }, "sess-1");
    const hooks: HookJSONOutput[] = [];
    let result: CallToolResult | undefined;
    let repeated: CallToolResult | undefined;
    const first = recordedTurn(uploadHook("toolu_first", (result) => hooks.push(result)));
    const retry: Step[] = [
      { t: "push", i: 1 },
      { t: "msg", m: { type: "command_lifecycle", state: "started", command_uuid: "$PUSH1" } },
      ...uploadHook("toolu_retry", (result) => hooks.push(result)),
      ...(outcome !== "denied" && outcome !== "new fingerprint" ? [
        { t: "canUse", tool: UPLOAD_TOOL, input: uploadInput, toolUseID: "toolu_retry" } as const,
        { t: "call", fn: async (query) => {
          const server = query.options.mcpServers?.circus;
          if (server?.type !== "sdk") throw new Error("The runner did not register the Library SDK server");
          const call = await connectTools(t, server);
          result = await call("library_upload", uploadInput);
          repeated = await call("library_upload", uploadInput);
        } } satisfies Step,
      ] : []),
      { t: "msg", m: { type: "result", subtype: "success", session_id: "$SESSION", uuid: crypto.randomUUID(), user_message_uuid: "$PUSH1" } },
    ];
    const h = new Harness([[...first, ...retry]], { deps: { libraryLink: link } });
    closeRunner(t, h);
    h.link.addInput({ inputId, text: "Send the output to the Library" });
    await h.start();
    await waitFor(() => turnsEnded(h).length === 1, "the first approval turn");
    const approval = h.link.approvals[0];
    expect(approval).toBeDefined();
    expect(JSON.parse(approval.display)).toEqual({ path: uploadPath, kind: "folder", files: 1, bytes: 5, name: "new.txt" });
    expect(approval.reason).toBe("Library uploads require one-time user approval.");
    expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "scanDeviceUpload"]);
    expect(hooks).toContainEqual({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.not.stringContaining("could not prepare"),
    } });
    if (outcome === "new fingerprint") scanFingerprint = "b".repeat(64);
    if (outcome !== "denied") h.link.grant(UPLOAD_TOOL, approval.matchKey, approval.device, approvalId);
    h.link.addInput({ inputId: approvalId, kind: InputKind.APPROVAL, text: outcome === "denied" ? "Upload denied." : "Upload approved." });
    h.runner.nudge([Reason.APPROVAL], 0n);
    await waitFor(() => turnsEnded(h).length === 2, "the retry turn to end");
    expect(h.link.reports.filter((r) => r.approvalInputIds.length)).toMatchObject([{ localSeq: 2n, approvalInputIds: [approvalId] }]);
    expect(turnsEnded(h).map((turn) => turn.outcome)).toEqual([TurnOutcome.COMPLETED, TurnOutcome.COMPLETED]);
    if (outcome === "denied" || outcome === "new fingerprint") {
      expect(hooks.at(-1)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(h.link.ops("consumeGrant")).toEqual([]);
      expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "scanDeviceUpload", "scanDeviceUpload"]);
      expect(h.link.approvals).toHaveLength(2);
      expect(h.link.approvals[1].display).toBe(approval.display);
      expect(h.link.approvals[1].matchKey).toBe(hash(approval.display + "\n" + scanFingerprint));
    } else {
      expect(hooks).toContainEqual({ hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "The user approved this upload once.",
      } });
      expect(h.query.canUseResults).toEqual([{ behavior: "allow", updatedInput: uploadInput }]);
      expect(h.link.ops("consumeGrant")).toMatchObject([{ tool: UPLOAD_TOOL, toolUseId: "toolu_retry" }]);
      expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "scanDeviceUpload", "scanDeviceUpload", "scanDeviceUpload", "uploadFromDevice"]);
      expect(requests.at(-1)).toMatchObject({
        case: "uploadFromDevice", value: { path: uploadInput.path, name: uploadInput.name, fingerprint },
      });
      expect(repeated?.isError).toBe(true);
      expect(repeated && callText(repeated)).toContain("one-time approval");
      if (outcome === "changed") {
        expect(result?.isError).toBe(true);
        expect(result && callText(result)).toMatch(/result\.txt.*changed since the user approved it/);
      } else {
        expect(result?.isError).toBeUndefined();
        expect(result?.content).toEqual([{ type: "text", text: "Created a new Library item [new.txt](circus://library/lib_retry)." }]);
      }
    }
  });
}

test("Library upload scan failure denies before a card is requested", async (t) => {
  const hooks: HookJSONOutput[] = [];
  const { link, requests } = fakeLibrary((op) => op.case === "prepareDevice"
    ? ok : { case: "deviceFailed", value: { code: DeviceCode.NOT_REGULAR } }, "sess-1");
  const h = new Harness([recordedTurn(uploadHook("toolu_upload", (result) => hooks.push(result)))], { deps: { libraryLink: link } });
  closeRunner(t, h);
  h.link.addInput({ inputId, text: "Upload the output" });
  await h.start();
  await waitFor(() => turnsEnded(h).length === 1, "turn ending after scan failure");
  expect(hooks).toContainEqual({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: expect.stringMatching(/result\.txt.*symbolic link or special file/),
  } });
  expect(h.link.approvals).toEqual([]);
  expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "scanDeviceUpload"]);
  expect(turnsEnded(h)[0].outcome).toBe(TurnOutcome.COMPLETED);
});

test("Library upload defaults its name to the basename returned by the device", async (t) => {
  const { tools, requests } = await setup(t, () => scanned());
  expect(await tools.prepare({ path: "." })).toMatchObject({ name: "result.txt", devicePath: uploadPath, fingerprint });
  expect(requests).toMatchObject([{ case: "scanDeviceUpload", value: { path: "." } }]);
});

for (const end of ["interrupt", "lease loss"] as const) test(`Library runner aborts an open scan on ${end}`, async (t) => {
  const opened = Promise.withResolvers<AbortSignal>();
  const scanEnded = Promise.withResolvers<void>();
  const hooks: HookJSONOutput[] = [];
  const link: LibraryLink = {
    async libraryConnection() {
      return { frameBytes: 256 << 10, async request(_id, _epoch, op, signal) {
        if (op.case === "prepareDevice") return create(LibraryReplySchema, { result: ok });
        expect(op.case).toBe("scanDeviceUpload");
        opened.resolve(signal);
        try {
          await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
          throw new Error("The scan should have been aborted");
        } finally {
          scanEnded.resolve();
        }
      } };
    },
  };
  const h = new Harness([recordedTurn(uploadHook("toolu_open", (result) => hooks.push(result)))], { deps: { libraryLink: link } });
  closeRunner(t, h);
  h.link.addInput({ inputId, text: "Upload the output" });
  await h.start();
  const signal = await opened.promise;
  expect(signal.aborted).toBe(false);
  if (end === "interrupt") h.runner.nudge([Reason.INTERRUPT], 1n);
  else h.runner.lose("the lease was lost");
  await waitFor(() => signal.aborted, "the open Library scan to be canceled");
  await scanEnded.promise;
  expect(h.link.approvals).toEqual([]);
});

test("a main session waits for script removal before the first turn and prepares once per lease", async (t) => {
  const preparation = Promise.withResolvers<Reply>();
  t.onTestFinished(() => preparation.resolve(ok));
  const { link, requests } = fakeLibrary(() => preparation.promise, "sess-1");
  const authFailure = fixture("text").steps.map((step) => {
    if (step.t === "msg" && step.m.type === "assistant") return { ...step, m: { ...step.m, error: "authentication_failed" } };
    if (step.t === "msg" && step.m.type === "result") return { ...step, m: { ...step.m, is_error: true, terminal_reason: "api_error" } };
    return step;
  });
  const h = new Harness([authFailure, fixture("text").steps], { deps: { libraryLink: link } });
  closeRunner(t, h);
  const requestsAtStart: string[][] = [];
  h.link.interceptors.push(({ op }) => {
    if (op.case === "reportTurn" && op.value.phase === ReportTurn_Phase.STARTED) {
      requestsAtStart.push(requests.map(({ case: operation }) => operation));
    }
    return undefined;
  });

  h.link.addInput({ inputId, text: "Start the first turn" });
  await h.start();
  await waitFor(() => requests.length === 1, "launch preparation");
  expect(requests[0]).toMatchObject({ case: "prepareDevice", value: { setupScript: "" } });
  expect(h.link.ops("takeInputs")).toEqual([]);
  expect(requestsAtStart).toEqual([]);
  preparation.resolve(ok);
  await waitFor(() => turnsEnded(h).length === 1 && h.query?.closed, "first turn to end and close its CLI");
  h.link.addInput({ inputId: approvalId, text: "Start a new CLI on the same lease" });
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => turnsEnded(h).length === 2, "second turn to finish without preparing again");
  expect(h.replay.instances).toHaveLength(2);
  expect(turnsEnded(h).map((turn) => turn.outcome)).toEqual([TurnOutcome.ERROR, TurnOutcome.COMPLETED]);
  expect(requestsAtStart).toEqual([["prepareDevice"], ["prepareDevice"]]);
  expect(requests.map((op) => op.case)).toEqual(["prepareDevice"]);
});

for (const recovers of [true, false]) test(`Library retries preparation before a read and ${recovers ? "clears the old failure" : "reports the new failure"}`, async (t) => {
  let prepares = 0;
  const retry = Promise.withResolvers<Reply>();
  t.onTestFinished(() => retry.resolve(ok));
  const read = reading("lib_ready", "ready.txt", Buffer.from("ready"));
  const { link, requests } = fakeLibrary((op) => {
    if (op.case !== "prepareDevice") return read(op);
    prepares++;
    if (prepares === 1) return { case: "rejected", value: { code: Code.DEVICE_UNAVAILABLE, message: "The device is unavailable." } };
    return prepares === 2 ? retry.promise : ok;
  }, "sess-1");
  const h = new Harness([fixture("text").steps], {
    lease(lease) { lease.setupScript = "echo old"; },
    deps: { libraryLink: link },
  });
  closeRunner(t, h);
  h.link.addInput({ inputId, text: "Start a turn" });
  await h.start();
  await waitFor(() => turnsEnded(h).length === 1, "turn to complete after preparation fails");
  expect(turnsEnded(h)[0].outcome).toBe(TurnOutcome.COMPLETED);
  expect(h.log.lines.filter((line) => line.message.includes("prepare the Library workspace"))).toEqual([
    expect.objectContaining({ level: "warn", fields: expect.objectContaining({ error: expect.stringContaining("device is unavailable") }) }),
  ]);
  const server = h.query.options.mcpServers?.circus;
  if (server?.type !== "sdk") throw new Error("The runner did not register the Library SDK server");
  const call = await connectTools(t, server);
  const readItem = () => call("library_read", { item_id: "lib_ready" });
  const firstCall = readItem();
  await waitFor(() => prepares === 2, "preparation retry");
  expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "prepareDevice"]);
  expect(requests.map((op) => op.case === "prepareDevice" && op.value.setupScript)).toEqual(["echo old", undefined]);
  retry.resolve(recovers ? ok : { case: "rejected", value: { code: Code.LIMIT, message: "Too many requests in progress." } });
  const first = await firstCall;
  expect(first.isError).toBeUndefined();
  expect(callText(first)).toContain("circus://library/lib_ready");
  expect(callText(first)).not.toContain("device is unavailable");
  if (recovers) expect(callText(first)).not.toContain("could not prepare");
  else expect(callText(first)).toMatch(/could not prepare the Library workspace.*Too many requests in progress/);
  const readSteps = ["getItem", "downloadToDevice", "readChunk"];
  expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "prepareDevice", ...readSteps]);

  const following = await readItem();
  expect(following.isError).toBeUndefined();
  expect(callText(following)).not.toContain("could not prepare");
  expect(callText(await readItem())).not.toContain("could not prepare");
  expect(requests.slice(2 + readSteps.length).map((op) => op.case)).toEqual(recovers
    ? [...readSteps, ...readSteps] : ["prepareDevice", ...readSteps, ...readSteps]);
});

test("Library upload surfaces the user's upload limit without retrying", async (t) => {
  let attempts = 0;
  const { tools, call } = await setup(t, (op) => {
    if (op.case === "scanDeviceUpload") return scanned();
    if (op.case !== "uploadFromDevice") throw new Error(`Unexpected ${op.case}`);
    if (++attempts === 1) return { case: "rejected", value: { code: Code.USER_LIMIT, message: "The user already has the maximum number of uploads in progress." } };
    return { case: "item", value: item("lib_retry", "new.txt", 5) };
  });
  tools.permit(uploadInput, await tools.prepare(uploadInput));
  const result = await call("library_upload", uploadInput);
  expect(result.isError).toBe(true);
  expect(callText(result)).toContain(uploadInput.path);
  expect(callText(result)).toMatch(/maximum number of uploads in progress.*try again after another upload finishes/i);
  expect(callText(result)).not.toContain("USER_LIMIT");
  expect(attempts).toBe(1);
});

test("Claude keeps the installed script path when its Library workspace fails", async (t) => {
  const setupPath = "/project/.circus/worktree-setup.sh";
  const { link } = fakeLibrary(() => ({ case: "ok", value: { setupPath, workspaceError: "blocked directory" } }), "sess-1");
  const h = new Harness([fixture("text").steps], {
    lease(lease) {
      lease.setupScript = "echo ready";
      lease.identity = create(SessionReply_IdentitySchema, { sessionName: "main", userName: "Alex" });
    },
    deps: { libraryLink: link },
  });
  closeRunner(t, h);
  h.link.addInput({ inputId, text: "Start a turn" });
  await h.start();
  await waitFor(() => turnsEnded(h).length === 1, "first turn");
  expect(h.query.options.systemPrompt).toMatchObject({ append: expect.stringContaining(setupPath) });
  expect(h.log.lines.some(({ fields }) => String(fields?.error).includes("blocked directory"))).toBe(true);
});
