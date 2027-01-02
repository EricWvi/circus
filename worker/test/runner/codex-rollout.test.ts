import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "@bufbuild/protobuf";
import { AcquireLeaseSchema, TranscriptEntrySchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi, type TestContext } from "vitest";
import { CODEX_ROLLOUT, RolloutFollower, resetRolloutProjection, restoreRollout } from "../../src/runner/codex-rollout.js";
import { Semaphore, SessionOps } from "../../src/runner/ops.js";
import { BATCH_BYTES, TranscriptMirror } from "../../src/runner/store.js";
import { FakeLink } from "./fake-link.js";
import { waitFor } from "./harness.js";

const scratch = resolve(import.meta.dirname, "../../../.tmp");
const id = "00000000-0000-4000-8000-0000000000aa";
const metadata = JSON.stringify({ type: "session_meta", payload: { id, timestamp: "2026-12-01T12:05:06.123Z" } });
const first = ' { "type": "response_item", "text": "雪" }';

async function home(t: TestContext) {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "rollout-"));
  t.onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  return root;
}

test("the follower polls complete, unmodified lines in order and batches bounded appends", async (t) => {
  const root = await home(t);
  const file = join(root, "rollout.jsonl");
  const fake = new FakeLink(root);
  await fake.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema) });
  const signal = new AbortController().signal;
  const ops = new SessionOps(fake, fake.sessionId, fake.epoch, signal, async () => {}, new Semaphore(1));
  const mirror = new TranscriptMirror(ops, { fenced: vi.fn(), releaseRequired: vi.fn() });
  const follower = new RolloutFollower(mirror);
  const failed = vi.fn();
  const large = JSON.stringify("x".repeat(BATCH_BYTES / 2));
  const partial = Buffer.from(first);
  const split = partial.indexOf(0xe9) + 1; // Split inside a UTF-8 character.
  await writeFile(file, Buffer.from(metadata + "\n"));
  await appendFile(file, partial.subarray(0, split));
  follower.follow(file, 0);
  follower.start(failed, 10);
  try {
    await waitFor(() => fake.ops("appendTranscript").length === 1, "poll uploaded complete metadata");
    await follower.flush();
    expect(fake.transcripts.get(CODEX_ROLLOUT)?.entries.map(({ json }) => json)).toEqual([metadata]);
    // The batches below are counted: a poll reading the append half written would upload its first lines as a batch of their own.
    follower.pause();
    await follower.flush();
    await appendFile(file, Buffer.concat([partial.subarray(split), Buffer.from(`\n${large}\n${large}\n${large}\n`)]));
    await follower.flush();
    const batches = fake.ops("appendTranscript");
    expect(batches.map(({ batchSeq }) => batchSeq)).toEqual([1n, 2n, 3n, 4n]);
    expect(batches.map(({ entries }) => entries.map(({ json }) => json))).toEqual([[metadata], [first, large], [large], [large]]);
    expect(batches.every(({ entries }) => entries.every(({ uuid }) => uuid === ""))).toBe(true);
    expect(failed).not.toHaveBeenCalled();
    await writeFile(file, metadata + "\n");
    await expect(follower.flush()).rejects.toThrow("replaced or truncated");
  } finally {
    follower.pause();
    mirror.dispose();
  }
});

test.for([
  ["equal", [metadata, first]],
  ["missing", undefined],
  ["shorter", [metadata]],
  ["longer", [metadata, first, '"unacknowledged"']],
  ["diverged", [metadata, '"different"']],
  ["partial", [metadata, first + "\n" + '"unacknowledged']],
] as const)("restore an authoritative rollout when the local file is %s", async ([kind, lines], t) => {
  const root = await home(t);
  const path = join(root, "sessions/2026/12/01", `rollout-2026-12-01T12-05-06-${id}.jsonl`);
  const previous = lines && !["missing", "shorter"].includes(kind) ?
    join(root, "sessions/2026/11/30", `rollout-2026-11-30T20-05-06-${id}.jsonl`) : undefined;
  const target = previous ?? path;
  if (lines) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, lines.join("\n") + (kind === "partial" ? "" : "\n"));
  }
  const originalInode = lines && (await stat(target)).ino;
  const reset = vi.fn(async () => {});
  const pages = async function* () {
    yield [create(TranscriptEntrySchema, { json: metadata })];
    if (kind === "equal" || kind === "diverged") expect(await readdir(root)).toEqual(["sessions"]);
    yield [create(TranscriptEntrySchema, { json: first })];
    if (kind === "equal") expect(await readdir(root)).toEqual(["sessions"]);
  };
  const stored = metadata + "\n" + first + "\n";
  expect(await restoreRollout(root, id, previous, pages(), reset, new AbortController().signal)).toEqual({
    path: target, bytes: Buffer.byteLength(stored),
  });
  expect(await readFile(target, "utf8")).toBe(stored);
  expect(reset).toHaveBeenCalledTimes(kind === "equal" ? 0 : 1);
  if (kind === "equal") expect((await stat(target)).ino).toBe(originalInode);
});

test.for([10, 12, 11])("a projection with migration %s and missing tables cannot replace the rollout", async (version, t) => {
  const root = await home(t);
  using db = new DatabaseSync(join(root, "thread_history_1.sqlite"));
  db.exec("CREATE TABLE _sqlx_migrations(version INTEGER, success INTEGER); CREATE TABLE thread_items(thread_id TEXT)");
  db.prepare("INSERT INTO _sqlx_migrations VALUES (?, 1)").run(version);
  db.prepare("INSERT INTO thread_items VALUES (?)").run(id);
  const path = join(root, "old.jsonl");
  await writeFile(path, metadata + "\n");
  async function* pages() {
    yield [create(TranscriptEntrySchema, { json: metadata }), create(TranscriptEntrySchema, { json: first })];
  }
  const signal = new AbortController().signal;
  await expect(restoreRollout(root, id, path, pages(), () => resetRolloutProjection(root, id, signal), signal))
    .rejects.toThrow("unsupported thread_history_1.sqlite schema");
  expect(await readFile(path, "utf8")).toBe(metadata + "\n");
  expect(db.prepare("SELECT thread_id FROM thread_items").get()?.thread_id).toBe(id);
});

test.for([10, 11, 12])("complete projection with migration %s must match the pinned schema", async (version, t) => {
  const root = await home(t);
  using db = new DatabaseSync(join(root, "thread_history_1.sqlite"));
  db.exec("CREATE TABLE _sqlx_migrations(version INTEGER, success INTEGER)");
  db.prepare("INSERT INTO _sqlx_migrations VALUES (?, 1)").run(version);
  const tables = ["thread_items", "thread_realtime_items", "thread_turns", "thread_history_projection_state"];
  for (const table of tables) {
    db.exec(`CREATE TABLE ${table}(thread_id TEXT)`);
    db.prepare(`INSERT INTO ${table} VALUES (?), ('other')`).run(id);
  }
  const reset = resetRolloutProjection(root, id, new AbortController().signal);
  if (version === 11) await reset;
  else await expect(reset).rejects.toThrow(`expected migration 11, found ${version}`);
  for (const table of tables) {
    const rows = db.prepare(`SELECT thread_id FROM ${table} ORDER BY thread_id`).all();
    expect(rows.map((row) => row.thread_id)).toEqual(version === 11 ? ["other"] : [id, "other"]);
  }
});

test("a cold resume can replace the rollout before Codex initializes the turn cache", async (t) => {
  const root = await home(t);
  using db = new DatabaseSync(join(root, "turn_metadata_1.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const signal = new AbortController().signal;
  async function* pages() {
    yield [create(TranscriptEntrySchema, { json: metadata })];
  }
  const restored = await restoreRollout(root, id, undefined, pages(), () => resetRolloutProjection(root, id, signal), signal);
  expect(await readFile(restored!.path, "utf8")).toBe(metadata + "\n");
  expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([]);
});

test.for(["PRAGMA user_version=1", "CREATE TABLE facts(payload BLOB)"])(
  "a turn cache missing turns after initialization is rejected (%s)", async (sql, t) => {
    const root = await home(t);
    using db = new DatabaseSync(join(root, "turn_metadata_1.sqlite"));
    db.exec(sql);
    await expect(resetRolloutProjection(root, id, new AbortController().signal))
      .rejects.toThrow("unsupported turn_metadata_1.sqlite schema");
  },
);

test("turn metadata cleanup is scoped to one rollout even without a history database", async (t) => {
  const root = await home(t);
  using db = new DatabaseSync(join(root, "turn_metadata_1.sqlite"));
  db.exec(`
    CREATE TABLE turns(id INTEGER PRIMARY KEY, rollout TEXT);
    CREATE TABLE facts(turn INTEGER REFERENCES turns(id) ON DELETE CASCADE);
  `);
  db.prepare("INSERT INTO turns VALUES (1, ?), (2, 'other')").run(id);
  db.exec("INSERT INTO facts VALUES (1), (2)");
  await resetRolloutProjection(root, id, new AbortController().signal);
  expect(db.prepare("SELECT * FROM turns").all()).toEqual([{ id: 2, rollout: "other" }]);
  expect(db.prepare("SELECT * FROM facts").all()).toEqual([{ turn: 2 }]);
  expect(await readdir(root)).toEqual(["turn_metadata_1.sqlite"]);
});
