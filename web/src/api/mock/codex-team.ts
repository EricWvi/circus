// The Codex agents of the mock's agent team: what a Codex worker records
// for a turn (`?mock=team`). Items are app-server's item/completed objects
// as KIND_CODEX_ITEM, errors its error notifications as KIND_CODEX_ERROR,
// and each turn ends with circus's own RESULT. One turn of thumb-cache
// holds every item type the Web draws, and one it has no card for.

import { nanoid } from "nanoid"

import type { Recorder } from "./sessions"

/** thumb-cache's final reply. */
export const CODEX_REPLY = [
  "The thumbnail cache is now capped by bytes with LRU eviction.",
  "",
  "- `internal/thumbs/cache.go`: entries keep their size; `Put` evicts the least recently used until the cache fits `MaxBytes` (64 MiB by default).",
  "- `internal/thumbs/lru.go`: a small intrusive list, so `Get` moves an entry to the front without allocating.",
  "- `internal/thumbs/cache_test.go`: fills the cache past its cap and checks that the oldest entries went first.",
  "- `internal/thumbs/legacy_cache.go`: removed; nothing used it.",
  "",
  "The public API is unchanged. `go test ./internal/thumbs/...` passes; the first run failed on an eviction off by one, fixed in `Put`.",
].join("\n")

/** codex-migrate's final reply, before its thread was lost. */
export const CODEX_THREAD_LOST_REPLY =
  "The loader now lives in `internal/config/load.go`, and every caller uses it. I left the old `pkg/legacyconfig` in place, since `cmd/importer` still imports it."

/**
 * A Codex agent's turn as session_read gives it to the main session: the
 * user's message, then one line per item, with a tool's result after it.
 */
export const codexTurnRead = (name: string, prompt: string) =>
  [
    `Session ${name}, turn 1 of 1`,
    "",
    `User: ${prompt}`,
    "[reasoning] **Looking at the cache**",
    "The cache is a plain map guarded by a mutex; nothing ever removes an entry.",
    "I’ll read the cache and its callers first, then add the cap.",
    `[tool] command /bin/bash -lc "rg -n 'thumbs\\.(New|Cache)' --type go"`,
    "[tool result] internal/worker/thumbs.go:22:\tcache := thumbs.New()",
    "[tool] command /bin/bash -lc \"go test ./internal/thumbs/...\"",
    "[tool result] --- FAIL: TestCacheEvictsOldestFirst (0.01s)",
    "FAIL",
    "[tool] command /bin/bash -lc \"go test ./internal/thumbs/...\"",
    "[tool result] ok  \tgithub.com/EricWvi/circus/internal/thumbs\t0.198s",
    CODEX_REPLY,
    "[completed]",
  ].join("\n")

/** A durable Codex item. */
export const item = (r: Recorder, payload: object) => r.durable("codex_item", { id: `item_${nanoid(10)}`, ...payload })

/** circus's RESULT of a Codex turn: the final reply, its errors and usage. */
export const codexResult = (reply: string, durationMs: number, errors: string[] = []) => ({
  result: reply,
  is_error: errors.length > 0,
  errors,
  duration_ms: durationMs,
  usage: { input_tokens: 48_210, output_tokens: 3_904, cache_read_input_tokens: 41_600, cache_creation_input_tokens: 0 },
})

const TEST_FAIL_OUTPUT = [
  ...Array.from({ length: 18 }, (_, i) => `=== RUN   TestCache/case_${String(i + 1).padStart(2, "0")}\n--- PASS: TestCache/case_${String(i + 1).padStart(2, "0")} (0.00s)`),
  "=== RUN   TestCacheEvictsOldestFirst",
  "    cache_test.go:58: after 5 puts over the cap: have 4 entries, want 3",
  "    cache_test.go:59: entry \"a.jpg\" should have been evicted",
  "--- FAIL: TestCacheEvictsOldestFirst (0.01s)",
  "FAIL",
  "FAIL\tgithub.com/EricWvi/circus/internal/thumbs\t0.214s",
  "FAIL",
].join("\n")

const TEST_PASS_OUTPUT = [
  ...Array.from({ length: 18 }, (_, i) => `=== RUN   TestCache/case_${String(i + 1).padStart(2, "0")}\n--- PASS: TestCache/case_${String(i + 1).padStart(2, "0")} (0.00s)`),
  "=== RUN   TestCacheEvictsOldestFirst",
  "--- PASS: TestCacheEvictsOldestFirst (0.01s)",
  "PASS",
  "ok  \tgithub.com/EricWvi/circus/internal/thumbs\t0.198s",
].join("\n")

const CACHE_DIFF = `@@ -12,18 +12,31 @@ type Cache struct {
 	mu      sync.Mutex
-	entries map[string][]byte
+	entries map[string]*entry
+	lru     list
+	size    int64
+	// MaxBytes caps the cache; 0 uses DefaultMaxBytes.
+	MaxBytes int64
 }

 func (c *Cache) Put(key string, data []byte) {
 	c.mu.Lock()
 	defer c.mu.Unlock()
-	c.entries[key] = data
+	if old, ok := c.entries[key]; ok {
+		c.remove(old)
+	}
+	e := &entry{key: key, data: data}
+	c.entries[key] = e
+	c.lru.pushFront(e)
+	c.size += int64(len(data))
+	for c.size > c.maxBytes() && c.lru.len() > 1 {
+		c.remove(c.lru.back())
+	}
 }
`

const LRU_FILE = `package thumbs

// entry is one cached thumbnail, linked into the cache's LRU list.
type entry struct {
	key        string
	data       []byte
	prev, next *entry
}

// list is an intrusive doubly linked list, most recently used first.
type list struct {
	head, tail *entry
	n          int
}

func (l *list) len() int { return l.n }
func (l *list) back() *entry { return l.tail }
`

const LEGACY_FILE = `package thumbs

// legacyCache was the cache before Cache; nothing uses it.
type legacyCache map[string][]byte
`

const FIX_DIFF = `@@ -27,7 +27,7 @@ func (c *Cache) Put(key string, data []byte) {
 	c.lru.pushFront(e)
 	c.size += int64(len(data))
-	for c.size > c.maxBytes() && c.lru.len() > 1 {
+	for c.size > c.maxBytes() && c.lru.len() > 0 && c.lru.back() != e {
 		c.remove(c.lru.back())
 	}
 }
`

/**
 * thumb-cache's turn: it reasons, plans, reads and searches, calls circus
 * MCP tools (one fails), changes files, runs the tests (they fail), Codex
 * retries a dropped stream, it fixes the bug, the tests pass, the context
 * is compacted, it views an image (an item the Web has no card for) and
 * answers. Returns the final reply.
 */
export function codexTurn(r: Recorder): string {
  r.turnStarted()
  item(r, {
    type: "reasoning",
    summary: [
      "**Looking at the cache**\n\nThe cache is a plain map guarded by a mutex; nothing ever removes an entry. A byte cap with LRU eviction needs each entry's size and an order of use.",
    ],
    content: [],
  })
  item(r, {
    type: "agentMessage",
    phase: "commentary",
    text: "I'll read the cache and its callers first, then add the cap.",
  })
  item(r, {
    type: "plan",
    text: "1. Read `internal/thumbs` and its callers\n2. Track entry sizes and an LRU list\n3. Evict in `Put` until the cache fits\n4. Add a test that fills it past the cap\n5. Remove the unused legacy cache",
  })
  item(r, {
    type: "commandExecution",
    command: "rg -n 'thumbs\\.(New|Cache)' --type go",
    cwd: "/home/eric/projects/circus/.circus/worktrees/thumb-cache",
    status: "completed",
    aggregatedOutput:
      "internal/thumbs/cache.go:9:func New() *Cache {\ninternal/web/thumbnail.go:31:\tcache: thumbs.New(),\ncmd/worker/main.go:88:\tthumbCache := thumbs.New()\n",
    exitCode: 0,
    durationMs: 140,
    commandActions: [],
  })
  item(r, {
    type: "webSearch",
    query: "golang container/list LRU allocation per Get",
    action: { type: "search", query: "golang container/list LRU allocation per Get", queries: ["golang container/list LRU allocation per Get"] },
  })
  item(r, {
    type: "mcpToolCall",
    server: "circus",
    tool: "issue_read",
    arguments: { issue: 6 },
    status: "completed",
    result: {
      content: [
        {
          type: "text",
          text: "#6 Thumbnail cache grows without bound (bug, p1)\n\nOn a worker up for a week the cache held 2.3 GiB. Cap it; 64 MiB is plenty for the dashboard's sizes.",
        },
      ],
    },
    durationMs: 92,
  })
  item(r, {
    type: "mcpToolCall",
    server: "circus",
    tool: "library_search",
    arguments: { query: "thumbnail cache size" },
    status: "failed",
    error: { message: "library_search: the Library is not available in this project" },
    durationMs: 35,
  })
  item(r, {
    type: "fileChange",
    status: "completed",
    changes: [
      { path: "internal/thumbs/cache.go", kind: { type: "update", move_path: null }, diff: CACHE_DIFF },
      { path: "internal/thumbs/lru.go", kind: { type: "add" }, diff: LRU_FILE },
      { path: "internal/thumbs/legacy_cache.go", kind: { type: "delete" }, diff: LEGACY_FILE },
    ],
  })
  item(r, {
    type: "commandExecution",
    command: "go test ./internal/thumbs/...",
    cwd: "/home/eric/projects/circus/.circus/worktrees/thumb-cache",
    status: "failed",
    aggregatedOutput: TEST_FAIL_OUTPUT,
    exitCode: 1,
    durationMs: 3_420,
    commandActions: [],
  })
  r.durable("codex_error", {
    error: { message: "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)" },
    willRetry: true,
    threadId: "thr_mock",
    turnId: "turn_mock",
  })
  item(r, {
    type: "reasoning",
    summary: ["**Off by one**\n\nThe loop stops at one entry left, but it may evict the entry just added. Stop at the new entry instead."],
    content: [],
  })
  item(r, {
    type: "fileChange",
    status: "completed",
    changes: [{ path: "internal/thumbs/cache.go", kind: { type: "update", move_path: null }, diff: FIX_DIFF }],
  })
  item(r, {
    type: "commandExecution",
    command: "go test ./internal/thumbs/...",
    cwd: "/home/eric/projects/circus/.circus/worktrees/thumb-cache",
    status: "completed",
    aggregatedOutput: TEST_PASS_OUTPUT,
    exitCode: 0,
    durationMs: 2_980,
    commandActions: [],
  })
  item(r, { type: "contextCompaction" })
  item(r, { type: "imageView", path: "/home/eric/projects/circus/web/public/sample-thumb.jpg" })
  item(r, { type: "agentMessage", phase: "final_answer", text: CODEX_REPLY })
  r.durable("result", codexResult(CODEX_REPLY, 184_000))
  return CODEX_REPLY
}

/** codex-migrate's turn, before its worker lost the thread: a short one. Returns its reply. */
export function codexThreadLostTurn(r: Recorder): string {
  r.turnStarted()
  item(r, {
    type: "commandExecution",
    command: "rg -l 'legacyconfig' --type go",
    cwd: "/home/eric/projects/circus/.circus/worktrees/codex-migrate",
    status: "completed",
    aggregatedOutput: "cmd/importer/main.go\ncmd/worker/main.go\ninternal/web/server.go\n",
    exitCode: 0,
    durationMs: 120,
    commandActions: [],
  })
  item(r, {
    type: "fileChange",
    status: "completed",
    changes: [
      {
        path: "cmd/worker/main.go",
        kind: { type: "update", move_path: null },
        diff: "@@ -14,7 +14,7 @@ import (\n-\t\"github.com/EricWvi/circus/pkg/legacyconfig\"\n+\t\"github.com/EricWvi/circus/internal/config\"\n )\n",
      },
    ],
  })
  item(r, { type: "agentMessage", phase: "final_answer", text: CODEX_THREAD_LOST_REPLY })
  r.durable("result", codexResult(CODEX_THREAD_LOST_REPLY, 41_000))
  return CODEX_THREAD_LOST_REPLY
}

/** thumb-resize's failed turn: the error its RESULT names. */
export const CODEX_TURN_ERROR = "unexpected status 401 Unauthorized: Your ChatGPT session expired. Sign in again to continue."

const RESIZE_CWD = "/home/eric/projects/circus/.circus/worktrees/thumb-resize"

/**
 * thumb-resize's turn, which shows the items the first Codex turn doesn't:
 * a command the approval policy declined, web searches that open a page,
 * find in one and search without a query, a file change that failed to
 * apply, one that moved a file and one without a diff, a retry without a
 * message, then an error Codex doesn't retry, which fails the turn.
 */
export function codexFailedTurn(r: Recorder): string {
  r.turnStarted()
  item(r, {
    type: "reasoning",
    summary: ["**Resizing**\n\nThe resize code sits beside the cache; it belongs in the imaging package, with a better filter."],
    content: [],
  })
  item(r, {
    type: "commandExecution",
    command: "rm -rf internal/thumbs/testdata/large",
    cwd: RESIZE_CWD,
    status: "declined",
    aggregatedOutput: "",
    exitCode: null,
    durationMs: null,
    commandActions: [],
  })
  item(r, { type: "webSearch", query: "", action: { type: "openPage", url: "https://pkg.go.dev/golang.org/x/image/draw" } })
  item(r, {
    type: "webSearch",
    query: "",
    action: { type: "findInPage", url: "https://pkg.go.dev/golang.org/x/image/draw", pattern: "CatmullRom" },
  })
  // A search whose query Codex didn't report.
  item(r, { type: "webSearch", query: "", action: { type: "search", queries: [] } })
  item(r, {
    type: "fileChange",
    status: "failed",
    changes: [
      {
        path: "internal/thumbs/resize.go",
        kind: { type: "update", move_path: null },
        diff: "@@ -40,3 +40,3 @@ func resize(src image.Image, w, h int) image.Image {\n-\tdraw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, src.Bounds(), draw.Over, nil)\n+\tdraw.CatmullRom.Scale(dst, dst.Bounds(), src, src.Bounds(), draw.Over, nil)\n",
      },
    ],
  })
  item(r, {
    type: "fileChange",
    status: "completed",
    changes: [
      {
        path: "internal/thumbs/resize.go",
        kind: { type: "update", move_path: "internal/imaging/resize.go" },
        diff: "@@ -1,3 +1,3 @@\n-package thumbs\n+package imaging\n",
      },
      // Only its mode changed: Codex gives no diff.
      { path: "scripts/gen-thumbs.sh", kind: { type: "update", move_path: null }, diff: "" },
    ],
  })
  // A retry Codex reported without a message.
  r.durable("codex_error", { error: { message: "" }, willRetry: true, threadId: "thr_mock_resize", turnId: "turn_mock_resize" })
  r.durable("codex_error", {
    error: { message: CODEX_TURN_ERROR },
    willRetry: false,
    threadId: "thr_mock_resize",
    turnId: "turn_mock_resize",
  })
  r.durable("result", codexResult("", 52_000, [CODEX_TURN_ERROR]))
  return CODEX_TURN_ERROR
}
