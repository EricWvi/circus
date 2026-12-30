import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { AttachmentDeviceError_Code as DeviceCode } from "@circus/proto/circus/v1/daemon_link_pb";
import { InputPriority, SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  SessionReply_Inputs_InputSchema, AttachmentReplySchema, AttachmentReply_Rejected_Code as Code, ReportTurn_Phase, SessionReply_Inputs_Input_Kind as InputKind,
  SessionReply_IdentitySchema, SessionState_GrantSchema, WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi, type TestContext } from "vitest";
import type { LibraryLink, LibraryOp } from "../src/link/index.js";
import { UPLOAD_TOOL } from "../src/library/contract.js";
import { mountClaudeTools } from "../src/library/claude.js";
import { LibraryTools, MESSAGE_TRANSFER_MS } from "../src/library/index.js";
import { LIBRARY_CHUNK_BYTES as CHUNK } from "../src/wire/codec.js";
import { Harness, waitFor } from "./runner/harness.js";
import { fixture } from "./runner/replay.js";

const sessionId = "session-using-library";
const devicePath = "/device/work/.circus/attachments/att_example";
const uploadPath = "/device/work/result.txt";
const fingerprint = "a".repeat(64);
const item = (id: string, name: string, bytes: number, files = 1, folder = false) => ({
  itemId: id, name, source: "user", latestVersion: 1, version: 1, versions: [{ version: 1, sizeBytes: BigInt(bytes), createdAtUnixMs: 1234n }], kind: folder ? 2 : 1, sizeBytes: BigInt(bytes), fileCount: files, createdAtUnixMs: 1234n,
});
const entry = (name: string, path: string, bytes: number, directory = false) => ({ name, path, sizeBytes: BigInt(bytes), directory });
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
const callText = ({ content }: CallToolResult) => content.filter((block) => block.type === "text").map((block) => block.text).join("\n");

type Reply = MessageInitShape<typeof AttachmentReplySchema>["result"];
type Handler = (op: LibraryOp) => Reply | Promise<Reply>;
const ok = { case: "ok", value: {} } as const satisfies Reply;
const notFound = { case: "rejected", value: { code: Code.NOT_FOUND, message: "The attachment or path was not found." } } as const;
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
        return create(AttachmentReplySchema, { result: await handler(op) });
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
        ? { case: "items", value: { items: [item("att_two", "two.txt", 2)] } }
        : { case: "items", value: { items: [item("att_one", "one", 7, 2, true)], nextPageToken: "next+page/1" } };
    }
    if (op.case === "listFolder") return { case: "entries", value: { entries: [entry("图 !.txt", "a b/图 !.txt", 7)] } };
    return notFound;
  });
  const first = callText(await call("attachment_list"));
  expect(first).toContain("[one](circus://attachment/att_one)");
  expect(first).toContain("folder, user, latest v1, available): v1: 7 bytes, 1970");
  expect(first).toContain("Next page token: next+page/1");
  expect(callText(await call("attachment_list", { page_token: "next+page/1" }))).toContain("[two.txt](circus://attachment/att_two)");
  expect(callText(await call("attachment_list", { id: "att_one", path: "a b" })))
    .toContain("[图 !.txt](circus://attachment/att_one/a%20b/%E5%9B%BE%20%21.txt)");
  expect(requests).toMatchObject([
    { case: "listItems", value: { pageToken: "" } }, { case: "listItems", value: { pageToken: "next+page/1" } },
    { case: "listFolder", value: { itemId: "att_one", path: "a b", pageToken: "" } },
  ]);
});

test("Library list and approved upload work when the device cannot prepare .circus", async (t) => {
  const record = item("att_ready", "ready.txt", 5);
  const blocked = { case: "deviceFailed", value: { code: DeviceCode.IO, message: 'prepare "/device/work/.circus": not a private directory' } } as const;
  const { link, requests } = fakeLibrary((op) => {
    if (op.case === "listItems") return { case: "items", value: { items: [record] } };
    if (op.case === "scanDeviceUpload") return scanned();
    if (op.case === "uploadFromDevice" || op.case === "getItem") return { case: "item", value: record };
    if (op.case === "downloadToDevice") return blocked;
    throw new Error(`Unexpected ${op.case}`);
  });
  const preparation = vi.fn(async () => "The device could not prepare the attachment workspace.");
  const tools = new LibraryTools(link, sessionId, 1n, new AbortController().signal, preparation);
  const call = await connectTools(t, mountClaudeTools(tools.definitions));
  const list = await call("attachment_list");
  expect(list.isError).toBeUndefined();
  expect(callText(list)).toContain("[ready.txt](circus://attachment/att_ready)");
  const input = { path: "result.txt" };
  const upload = await call("attachment_upload", input);
  expect(upload.isError).toBeUndefined();
  expect(callText(upload)).toBe("Published attachment [ready.txt](circus://attachment/att_ready?v=1) (v1).");
  expect(preparation).not.toHaveBeenCalled();

  const read = await call("attachment_read", { id: record.itemId });
  expect(read.isError).toBe(true);
  expect(callText(read)).toContain(".circus");
  expect(callText(read)).toContain("The device could not prepare the attachment workspace.");
  expect(preparation).toHaveBeenCalledTimes(1);
  expect(requests.map((op) => op.case)).toEqual(["listItems", "scanDeviceUpload", "uploadFromDevice", "getItem", "downloadToDevice"]);
});

test("Library read downloads the text to the device and applies the range only to inline lines", async (t) => {
  const data = Buffer.from("first\r\nsecond\r\nthird\n");
  const { call, requests } = await setup(t, reading("att_example", "text.txt", data));
  const result = await call("attachment_read", { id: "att_example", offset: 2, limit: 1 });
  expect(result.isError).toBeUndefined();
  expect(callText(result)).toBe(
    `Attachment copy is available at "${devicePath}" (${data.length} bytes). It is a read-only copy of ` +
    '[text.txt](circus://attachment/att_example?v=1) (attachment att_example). Do not modify it. ' +
    'You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".\n\n2\tsecond',
  );
  expect(requests).toMatchObject([
    { case: "getItem", value: { itemId: "att_example" } },
    { case: "downloadToDevice", value: { itemId: "att_example", path: "" } },
    { case: "readChunk", value: { itemId: "att_example", path: "", offset: 0n, length: data.length } },
  ]);
  expect(callText(await call("attachment_read", { id: "att_example", offset: 6 }))).toContain("Offset 6 is beyond the end");
});

for (const [signature, mimeType] of [
  [Buffer.from("89504e470d0a1a0a", "hex"), "image/png"],
  [Buffer.from("ffd8ff", "hex"), "image/jpeg"], [Buffer.from("GIF89a"), "image/gif"],
  [Buffer.from("RIFF0000WEBP"), "image/webp"],
] as const) test(`Library read inlines ${mimeType} from multiple chunks`, async (t) => {
  const data = Buffer.concat([signature, Buffer.alloc(CHUNK * 2)]);
  const { call, requests } = await setup(t, reading("att_example", "no-extension", data));
  const result = await call("attachment_read", { id: "att_example", offset: 999, limit: 1 });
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
  const { call, requests } = await setup(t, reading("att_example", "image.gif", data));
  const result = await call("attachment_read", { id: "att_example" });
  expect(result.content).toHaveLength(1);
  expect(callText(result)).toContain("exceeds the 5 MB base64 inline limit");
  expect(callText(result)).toContain(devicePath);
  expect(requests.map((op) => op.case)).toEqual(["getItem", "downloadToDevice", "readChunk"]);
});

test("Library read gives only the copy and a note for other file types", async (t) => {
  const { call } = await setup(t, reading("att_example", "report.pdf", Buffer.from("%PDF-1.7\ntext")));
  const result = await call("attachment_read", { id: "att_example" });
  expect(result.content).toHaveLength(1);
  expect(callText(result)).toContain(devicePath);
  expect(callText(result)).toContain("This file type is available from the local copy.");
  expect(callText(result)).not.toContain("%PDF");
});

test("Library read bounds default text and reports a line that cannot fit inline", async (t) => {
  const data = Buffer.from("short line\n" + "x".repeat(300 << 10));
  const { call, requests } = await setup(t, reading("att_example", "long.txt", data));
  const result = callText(await call("attachment_read", { id: "att_example" }));
  expect(result).toContain("1\tshort line");
  expect(result).toContain("Read the rest from that copy with your file tools");
  expect(callText(await call("attachment_read", { id: "att_example", offset: 2 }))).toContain("Line 2 is too long");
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
  const { call, requests } = await setup(t, reading("att_example", "log.txt", data));
  const result = await call("attachment_read", { id: "att_example", offset, limit: 3 });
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
    const { call } = await setup(t, reading("att_example", "text.txt", data));
    const result = await call("attachment_read", { id: "att_example", offset: 194, limit: 4 });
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
      case "getItem": return { case: "item", value: item("att_example", "bundle", 12, 2, true) };
      case "downloadToDevice": return downloaded(devicePath + (op.value.path ? "/" + op.value.path : ""), 6);
      case "listFolder": {
        if (op.value.path === "") return { case: "entries", value: { entries: [entry("sub", "sub", 6, true)] } };
        if (!op.value.pageToken) return { case: "entries", value: { entries: [entry("other", "sub/other", 6)], nextPageToken: "next" } };
        return { case: "entries", value: { entries: [entry("text", "sub/text", 6)] } };
      }
      default: return chunk(op, data);
    }
  });
  const folder = await call("attachment_read", { id: "att_example" });
  expect(callText(folder)).toContain(`"${devicePath}"`);
  expect(requests.map((op) => op.case)).toEqual(["getItem", "downloadToDevice"]);
  const directory = await call("attachment_read", { id: "att_example", path: "sub" });
  expect(callText(directory)).toContain(`"${devicePath}/sub"`);
  expect(requests.map((op) => op.case)).toEqual(["getItem", "downloadToDevice", "getItem", "downloadToDevice", "listFolder"]);
  const file = await call("attachment_read", { id: "att_example", path: "sub/text" });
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
  [DeviceCode.NOT_FOUND]: /attachment service path or device working directory was not found.*folder path with attachment_list.*Ask the user to check the working directory/i,
  [DeviceCode.NOT_REGULAR]: /symbolic link or special file.*choose a regular file/i,
  [DeviceCode.TOO_LARGE]: /transfer exceeds a size or count limit\.$/i,
  [DeviceCode.INVALID_NAME]: /name is invalid.*rename it/i,
  [DeviceCode.CHANGED]: /changed since the scan.*retry the upload/i,
  [DeviceCode.NO_SPACE]: /insufficient disk space.*ask the user to free space/i,
  [DeviceCode.NAME_CONFLICT]: /same name on the device.*choose a single file/i,
  [DeviceCode.CORRUPT]: /copy did not match.*try again later/i,
  [DeviceCode.IO]: /could not read or write.*check permissions/i,
  [DeviceCode.PERMISSION_DENIED]: /not allowed to read.*check its permissions/i,
};
const rejectionMessages: Record<Code, RegExp> = {
  [Code.UNSPECIFIED]: /rejected\.$/,
  [Code.INVALID]: /rejected.*check the item ID and path with attachment_list/i,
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
    ? { case: "item", value: item("att_example", "folder", 6, 1, true) }
    : { case: "deviceFailed", value: { code: +code } });
  const result = await call("attachment_read", { id: "att_example", path: "nested/file" });
  expect(result.isError).toBe(true);
  expect(callText(result)).toContain("att_example/nested/file");
  expect(callText(result)).toMatch(message);
  expect(callText(result)).not.toContain("CODE_");
});

for (const [code, message] of Object.entries(rejectionMessages)) test(`Library names the path and gives recovery advice for rejection ${Code[+code]}`, async (t) => {
  if (+code === Code.LIMIT) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    t.onTestFinished(() => { vi.useRealTimers(); });
  }
  const { call } = await setup(t, (op) => op.case === "getItem"
    ? { case: "item", value: item("att_example", "folder", 6, 1, true) }
    : { case: "rejected", value: { code: +code } });
  const pending = call("attachment_read", { id: "att_example", path: "nested/file" });
  if (+code === Code.LIMIT) await vi.advanceTimersByTimeAsync(31_000);
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(callText(result)).toContain("att_example/nested/file");
  expect(callText(result)).toMatch(message);
  expect(callText(result)).not.toContain("CODE_");
});

test("Library reports a fenced lease without exposing protocol text", async (t) => {
  const { call } = await setup(t, () => ({ case: "fenced", value: { epoch: 2n } }));
  const result = await call("attachment_read", { id: "att_example", path: "nested/file" });
  expect(result.isError).toBe(true);
  expect(callText(result)).toMatch(/att_example\/nested\/file.*session lease was lost.*Do not retry this request in this turn.*check whether it took effect before repeating it/);
});

test("Library reports the failing entry from a device diagnostic", async (t) => {
  const { call } = await setup(t, (op) => op.case === "getItem"
    ? { case: "item", value: item("att_example", "folder", 6, 1, true) }
    : { case: "deviceFailed", value: { code: DeviceCode.IO, message: "Permission denied for nested/private.txt" } });
  const result = await call("attachment_read", { id: "att_example" });
  expect(result.isError).toBe(true);
  expect(callText(result)).toMatch(/att_example.*Permission denied for nested\/private\.txt.*check permissions/i);
});

test("Library rejects invalid item IDs, traversal and overlong UTF-8 paths before requests", async (t) => {
  const { call, requests } = await setup(t, () => notFound);
  for (const input of [
    { id: "att_../x" }, { id: "att_ok\n" }, { id: "att_ok", path: "a/../b" }, { id: "att_ok", path: "/absolute" },
    { id: "att_ok", path: Array(7).fill("é".repeat(100)).join("/") },
  ]) {
    expect((await call("attachment_read", input)).isError).toBe(true);
  }
  expect(requests).toHaveLength(0);
});

const inputId = "00000000-0000-4000-8000-000000000001";
const approvalId = "00000000-0000-4000-8000-000000000002";
const uploadInput = { path: "result.txt", name: "new.txt" };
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
    "/test/ledger", "# Attachments", "circus://attachment/<id>", "mcp__circus__attachment_list",
    "mcp__circus__attachment_read", UPLOAD_TOOL, "Copies are read-only", ".circus/attachments/", "publish a new version",
    "outside the project under `.circus/local/`", "?v=<n>",
  ]) expect(append).toContain(fragment);
});

function closeRunner(t: TestContext, h: Harness) {
  t.onTestFinished(async () => { h.runner?.shutdown(); await h.done; await rm(h.cwd, { recursive: true, force: true }); });
}

test("Attachment upload scans and rechecks every version without approval", async (t) => {
  const { call, requests } = await setup(t, (op) => op.case === "scanDeviceUpload" ? scanned()
    : { case: "item", value: { ...item("att_example", "result.txt", 5), version: 2 } });
  const result = await call("attachment_upload", { path: "result.txt", id: "att_example" });
  expect(callText(result)).toContain("circus://attachment/att_example?v=2");
  expect(requests).toMatchObject([{ case: "scanDeviceUpload" },
    { case: "uploadFromDevice", value: { attachmentId: "att_example", fingerprint, name: "result.txt" } }]);
});

test("Library upload defaults its name to the basename returned by the device", async (t) => {
  const { tools, requests } = await setup(t, () => scanned());
  expect(await tools.prepare({ path: "." })).toMatchObject({ name: "result.txt", devicePath: uploadPath, fingerprint });
  expect(requests).toMatchObject([{ case: "scanDeviceUpload", value: { path: "." } }]);
});

for (const end of ["interrupt", "lease loss"] as const) test(`Library runner aborts an open scan on ${end}`, async (t) => {
  const opened = Promise.withResolvers<AbortSignal>();
  const scanEnded = Promise.withResolvers<void>();
  const link: LibraryLink = {
    async libraryConnection() {
      return { frameBytes: 256 << 10, async request(_id, _epoch, op, signal) {
        if (op.case === "prepareDevice") return create(AttachmentReplySchema, { result: ok });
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
  const lease = new AbortController();
  const tools = new LibraryTools(link, sessionId, 1n, lease.signal);
  const call = await connectTools(t, mountClaudeTools(tools.definitions));
  const pending = call("attachment_upload", uploadInput);
  const signal = await opened.promise;
  expect(signal.aborted).toBe(false);
  if (end === "interrupt") tools.interrupt();
  else lease.abort();
  await waitFor(() => signal.aborted, "the open Library scan to be canceled");
  await scanEnded.promise;
  expect((await pending).isError).toBe(true);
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
  const read = reading("att_ready", "ready.txt", Buffer.from("ready"));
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
  expect(h.log.lines.filter((line) => line.message.includes("prepare the attachment workspace"))).toEqual([
    expect.objectContaining({ level: "warn", fields: expect.objectContaining({ error: expect.stringContaining("device is unavailable") }) }),
  ]);
  const server = h.query.options.mcpServers?.circus;
  if (server?.type !== "sdk") throw new Error("The runner did not register the attachment SDK server");
  const call = await connectTools(t, server);
  const readItem = () => call("attachment_read", { id: "att_ready" });
  const firstCall = readItem();
  await waitFor(() => prepares === 2, "preparation retry");
  expect(requests.map((op) => op.case)).toEqual(["prepareDevice", "prepareDevice"]);
  expect(requests.map((op) => op.case === "prepareDevice" && op.value.setupScript)).toEqual(["echo old", undefined]);
  retry.resolve(recovers ? ok : { case: "rejected", value: { code: Code.LIMIT, message: "Too many requests in progress." } });
  const first = await firstCall;
  expect(first.isError).toBeUndefined();
  expect(callText(first)).toContain("circus://attachment/att_ready");
  expect(callText(first)).not.toContain("device is unavailable");
  if (recovers) expect(callText(first)).not.toContain("could not prepare");
  else expect(callText(first)).toMatch(/could not prepare the attachment workspace.*Too many requests in progress/);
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
    return { case: "item", value: item("att_retry", "new.txt", 5) };
  });
  const result = await call("attachment_upload", uploadInput);
  expect(result.isError).toBe(true);
  expect(callText(result)).toContain(uploadInput.path);
  expect(callText(result)).toMatch(/maximum number of uploads in progress.*try again after another upload finishes/i);
  expect(callText(result)).not.toContain("USER_LIMIT");
  expect(attempts).toBe(1);
});

test("Claude keeps the installed script path when its attachment workspace fails", async (t) => {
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

test("Claude receives image blocks and device paths while the view keeps the original text and metadata", async (t) => {
  const png = Buffer.from("89504e470d0a1a0a1122334455", "hex");
  const { link, requests } = fakeLibrary((op) => {
    if (op.case === "prepareDevice") return ok;
    if (op.case === "downloadToDevice") return op.value.itemId === "att_missing" ? notFound : downloaded(devicePath, png.length);
    return chunk(op, png);
  }, "sess-1");
  const h = new Harness([fixture("text").steps], { deps: { libraryLink: link } });
  closeRunner(t, h);
  h.link.addInput({ inputId, kind: InputKind.USER, text: "look", attachments: [
    item("att_photo", "photo.png", png.length), item("att_missing", "missing.txt", 10),
  ] });
  await h.start();
  await waitFor(() => turnsEnded(h).length === 1, "image turn");
  expect(h.query.pushed[0].message.content).toEqual(expect.arrayContaining([
    { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
    { type: "text", text: expect.stringContaining(devicePath) },
  ]));
  expect(JSON.stringify(h.query.pushed[0].message.content)).toMatch(/missing.txt.*download failed.*attachment_read/);
  expect(requests.filter((op) => op.case === "downloadToDevice").map((op) => op.value.itemId)).toEqual(["att_photo", "att_missing"]);
  expect(h.link.events.filter((event) => event.kind === Kind.ATTACHMENT_TRANSFER)).toMatchObject([
    { ephemeral: true, payload: { input_id: inputId, active: true } },
    { ephemeral: true, payload: { input_id: inputId, active: false } },
  ]);
  expect(h.link.events.find((event) => event.kind === Kind.USER)?.payload).toMatchObject({
    message: { content: "look" }, attachments: [{ id: "att_photo", name: "photo.png" }, { id: "att_missing" }],
  });
});

test("message images share one encoded budget even if the device fails", async () => {
  const png = Buffer.alloc(3_750_001);
  Buffer.from("89504e470d0a1a0a", "hex").copy(png);
  const images = [png, png.subarray(0, 3_749_991), png.subarray(0, 9), png.subarray(0, 8)];
  const { link, requests } = fakeLibrary((op) => {
    if (op.case === "downloadToDevice") return op.value.itemId === "att_1" ? notFound : downloaded(devicePath, 1);
    if (op.case !== "readChunk") throw new Error("unexpected request");
    return chunk(op, images[Number(op.value.itemId.slice(4))]);
  });
  const tools = new LibraryTools(link, sessionId, 1n, new AbortController().signal);
  const input = create(SessionReply_Inputs_InputSchema, {
    inputId, attachments: images.map((data, i) => item("att_" + i, "pic.png", data.length)),
  });
  const result = await tools.deliver(input, () => {});
  expect(result.images.map((image) => image.source.data.length)).toEqual([4_999_988, 12]);
  expect(result.note.match(/5 MB base64/g)).toHaveLength(2);
  expect(result.note).toMatch(/att_1.*download failed.*attachment_read/);
  expect(requests.filter((r) => r.case === "downloadToDevice")).toHaveLength(4);
});

test("one deadline bounds the message, including a stalled device", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn(async (_id: string, _epoch: bigint, _op: LibraryOp, signal: AbortSignal) =>
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    const tools = new LibraryTools({ async libraryConnection() { return { frameBytes: 1 << 18, request }; } },
      sessionId, 1n, new AbortController().signal);
    const status = vi.fn();
    const pending = tools.deliver(create(SessionReply_Inputs_InputSchema, {
      inputId, attachments: [item("att_a", "a", 1), item("att_b", "b", 1)],
    }), status);
    await vi.advanceTimersByTimeAsync(MESSAGE_TRANSFER_MS);
    const result = await pending;
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.note.match(/transfer timed out/g)).toHaveLength(2);
    expect(status.mock.calls).toEqual([[{ input_id: inputId, active: true }], [{ input_id: inputId, active: false }]]);
  } finally {
    vi.useRealTimers();
  }
});

test("Claude Stop cancels the first attachment delivery before the SDK sees it", async (t) => {
  const started = Promise.withResolvers<AbortSignal>();
  const link: LibraryLink = { async libraryConnection() {
    return { frameBytes: 1 << 18, async request(_id, _epoch, op, signal) {
      if (op.case === "prepareDevice") return create(AttachmentReplySchema, { result: ok });
      started.resolve(signal);
      return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    } };
  } };
  const h = new Harness([fixture("text").steps], { deps: { libraryLink: link } });
  closeRunner(t, h);
  h.link.addInput({ inputId, kind: InputKind.USER, text: "look", attachments: [item("att_photo", "photo.png", 12)] });
  await h.start();
  const signal = await started.promise;
  h.runner.nudge([Reason.INTERRUPT], 1n);
  await waitFor(() => turnsEnded(h).length === 1, "stopped transfer");
  expect(signal.aborted).toBe(true);
  expect(h.query.pushed).toEqual([]);
  expect(turnsEnded(h)[0]).toMatchObject({ outcome: TurnOutcome.STOPPED, deferredInputIds: [inputId] });
  expect(h.link.persistedInputs.has(inputId)).toBe(false);
});

test("Claude interrupts the earlier turn before downloading a NOW attachment", async (t) => {
  const atDownload: number[] = [];
  const { link } = fakeLibrary((op) => {
    if (op.case === "prepareDevice") return ok;
    atDownload.push(h.query.interrupts);
    return downloaded(devicePath, 0);
  }, "sess-1");
  const h = new Harness([fixture("interrupt-stream").steps], { deps: { libraryLink: link } });
  closeRunner(t, h);
  h.link.addInput({ inputId, kind: InputKind.USER, text: "first" });
  await h.start();
  await waitFor(() => h.link.reports.some((r) => r.phase === ReportTurn_Phase.STARTED), "first turn");
  h.link.addInput({ inputId: approvalId, kind: InputKind.USER, text: "urgent", priority: InputPriority.NOW,
    attachments: [item("att_a", "a", 0)] });
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => h.query.pushed.length === 2, "urgent prompt");
  expect(atDownload).toEqual([1]);
  expect(h.query.pushed[1].priority).toBe("now");
});

async function queuedTransfer(t: TestContext, first: "running" | "fallback" | "late" | "silent" | "finished") {
  const started = Promise.withResolvers<AbortSignal>();
  const ready = Promise.withResolvers<void>();
  const link: LibraryLink = { async libraryConnection() {
    return { frameBytes: 1 << 18, async request(_id, _epoch, op, signal) {
      if (op.case === "prepareDevice") return create(AttachmentReplySchema, { result: ok });
      if (op.case === "downloadToDevice" && op.value.itemId === "att_first") {
        return create(AttachmentReplySchema, { result: downloaded(devicePath, 0) });
      }
      started.resolve(signal);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      if (first === "late") await ready.promise;
      throw signal.reason;
    } };
  } };
  const message = { session_id: "$SESSION", user_message_uuids: ["$PUSH0"] };
  const fallback = first === "fallback";
  const applyFlagSettings = vi.fn(async () => {});
  // Hold the first SDK init until the second input has opened a turn.
  const h = new Harness([[
    { t: "push", i: 0 },
    { t: "call", fn: async () => {
      const signal = await started.promise;
      if (first === "late") {
        h.runner.nudge([Reason.INTERRUPT], 1n);
        await waitFor(() => signal.aborted, "Stop before SDK init");
      }
    } },
    { t: "msg", m: { ...message, type: "system", subtype: "init", fast_mode_state: fallback ? "off" : undefined, uuid: crypto.randomUUID() } },
    ...(first === "silent" || first === "finished" ? [
      { t: "msg" as const, m: { ...message, type: "result", subtype: "success", uuid: crypto.randomUUID() } },
    ] : []),
    { t: "call", fn: () => ready.resolve() },
  ]], { deps: { libraryLink: link }, replay: { onQuery: q => Object.assign(q, { applyFlagSettings }) } });
  closeRunner(t, h);
  h.link.addInput({ inputId, kind: InputKind.USER, text: "first", deferred: first === "silent",
    attachments: first === "silent" ? [item("att_first", "first", 0, 1, true)] : [] });
  h.link.addInput({ inputId: approvalId, kind: InputKind.USER, text: "second", attachments: [item("att_second", "second", 12)] });
  if (fallback) h.link.lease.config!.speed = "fast";
  await h.start();
  if (fallback) {
    // Init has reported the fallback but cannot apply it until the download releases the input queue.
    await waitFor(() => h.link.ops("reportSettings").some(({ setting }) =>
      setting.case === "speed" && setting.value.applied === "fast" && setting.value.effective === "standard"), "fast mode fallback");
    expect(applyFlagSettings).not.toHaveBeenCalled();
  } else await ready.promise;
  return { h, signal: await started.promise, applyFlagSettings };
}

test.for(["running", "late", "fallback"] as const)("Stop waits for an earlier SDK prompt with a %s init during download", async (first, t) => {
  const { h, signal, applyFlagSettings } = await queuedTransfer(t, first);
  if (first !== "late") h.runner.nudge([Reason.INTERRUPT], 1n);
  await waitFor(() => signal.aborted && h.query.interrupts === 1, "SDK and download interruption");
  expect(turnsEnded(h)).toHaveLength(0);
  h.query.emit({ type: "result", subtype: "success", terminal_reason: "aborted", uuid: crypto.randomUUID(),
    session_id: h.query.sessionId, user_message_uuids: [inputId] });
  await waitFor(() => turnsEnded(h).length === 1, "interrupted SDK result");
  if (first === "fallback") expect(applyFlagSettings).toHaveBeenCalledWith({ fastMode: false });
  expect(h.link.turns.size).toBe(1);
  expect(turnsEnded(h)[0]).toMatchObject({ outcome: TurnOutcome.STOPPED, deferredInputIds: [approvalId], persisted: { inputIds: [inputId] } });
  expect(h.query.pushed).toHaveLength(1);
});

test("Stop ends the download turn after a silent deferred attachment", async (t) => {
  const { h, signal } = await queuedTransfer(t, "silent");
  expect(h.query.pushed[0].shouldQuery).toBe(false);
  h.runner.nudge([Reason.INTERRUPT], 1n);
  await waitFor(() => turnsEnded(h).length === 1, "silent companion transfer stopped");
  expect(signal.aborted).toBe(true);
  expect(h.query.interrupts).toBe(0);
  expect(turnsEnded(h)[0]).toMatchObject({ outcome: TurnOutcome.STOPPED, deferredInputIds: [approvalId] });
  expect(h.query.pushed).toHaveLength(1);
});

test("Stop targets the reopened transfer after the first SDK result", async (t) => {
  const { h, signal } = await queuedTransfer(t, "finished");
  expect(h.link.turns.size).toBe(2);
  expect(signal.aborted).toBe(false);
  h.runner.nudge([Reason.INTERRUPT], 2n);
  await waitFor(() => turnsEnded(h).length === 2, "reopened transfer stopped");
  expect(signal.aborted).toBe(true);
  expect(h.query.interrupts).toBe(0);
  expect(turnsEnded(h)).toMatchObject([
    { localSeq: 1n, outcome: TurnOutcome.COMPLETED },
    { localSeq: 2n, outcome: TurnOutcome.STOPPED, deferredInputIds: [approvalId] },
  ]);
  expect(h.query.pushed).toHaveLength(1);
});
