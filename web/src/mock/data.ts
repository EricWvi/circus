import type { Effort, KeepaliveState, KeepaliveStopReason, Location } from "@/api/types"

/** Demo data of the mock backend (`api/mock`). */

export interface SeedProject {
  id: string
  name: string
  locations: Location[]
}

/**
 * How a seeded session's history ends, after a first exchange:
 * - `idle`: nothing more.
 * - `approval`: a tool call waits for approval.
 * - `interrupted`: the worker was lost in the second turn.
 * - `broken`: the second turn's transcript couldn't be saved.
 * - `read_only`: the second turn's reply went over the session's transcript
 *   cap, so the session became read-only.
 * - `stopped_tool`: the user stopped the second turn while its Bash call ran.
 * - `queued`: the second message waits for a worker to take the session.
 * - `running`: the second turn is still running.
 * - `bgtasks`: the second turn started background Bash tasks: one
 *   completed, one failed, one was lost with its worker and one (a dev
 *   server) still runs.
 * - `long`: five more exchanges, each with a reply of several paragraphs.
 */
export type SeedEnding =
  | "idle"
  | "approval"
  | "interrupted"
  | "broken"
  | "read_only"
  | "stopped_tool"
  | "queued"
  | "running"
  | "bgtasks"
  | "long"
  | "device"

export interface SeedSession {
  id: string
  projectId: string
  /** The first message, which names the session. */
  title: string
  /** Minutes before the page loaded. */
  minutesAgo: number
  device: string
  ending: SeedEnding
  /** The second message, for endings that have a second turn. */
  followUp?: string
  /** The command waiting for approval (`approval`) or stopped while running (`stopped_tool`). */
  command?: string
  /** The session's model; claude-opus-5-5 when missing. */
  model?: string
  /** The session's effort; the start effort (`medium`) when missing. */
  effort?: Effort
  /** The session holds a lease (it was taken by a worker and keeps it while idle). */
  leased?: boolean
  /**
   * The worker holding the lease lost its connection this many seconds
   * before the page loaded; the lease ends a minute after that.
   */
  workerDisconnectedSecondsAgo?: number
  /**
   * The session is unread, read through the end (the RESULT) of this many
   * turns: the session page's unread line goes above the first message
   * after that. Read through its last event when missing.
   */
  readThroughTurn?: number
  /**
   * Created in remote mode although its device's machine has a worker (that
   * worker didn't offer its model then); local mode on such a machine when
   * missing.
   */
  remote?: boolean
  /** Its prompt cache and keepalive, as the control plane last knew them; none when missing. */
  cache?: SeedCache
}

/** A seeded session's prompt cache and keepalive. Times are seconds from the page load. */
export interface SeedCache {
  /** When the cache expires: negative when it has already. */
  expiresIn: number
  /** The tier; 1 hour when missing. */
  ttl?: "5m" | "1h"
  keepalive?: boolean
  state?: KeepaliveState
  stopReason?: KeepaliveStopReason
  /** The next attempt (scheduled), or the running one's start (negative). */
  nextIn?: number
  /** A fork would read the whole prefix; true when missing. */
  prefixStable?: boolean
  /** The keepalive attempts recorded before, oldest first, a few minutes apart. */
  attempts?: ("ok" | "prefix_changed" | "failed" | "missed" | "canceled")[]
}

export const projects: SeedProject[] = [
  {
    id: "circus",
    name: "circus",
    locations: [
      { device: "eric-mbp", path: "/Users/eric/src/circus" },
      { device: "devbox", path: "/home/eric/src/circus" },
    ],
  },
  {
    id: "palace",
    name: "palace",
    locations: [
      { device: "palace-builder", path: "/srv/palace" },
      { device: "eric-mbp", path: "/Users/eric/src/palace" },
    ],
  },
  {
    id: "toolbox",
    name: "toolbox",
    locations: [
      { device: "eric-win", path: "C:\\Users\\eric\\src\\toolbox" },
      { device: "devbox", path: "/home/eric/src/toolbox" },
    ],
  },
]

export const sessions: SeedSession[] = [
  {
    id: "fix-auth-refresh",
    projectId: "circus",
    title: "Fix flaky auth token refresh tests",
    // Its last activity is the approval, asked 30 s before the page
    // loaded (sessions.ts), so the card stays pending for about 14 minutes
    // after each load.
    minutesAgo: 0,
    device: "eric-mbp",
    ending: "approval",
    followUp: "Push the fix to a branch",
    command: "git push -u origin fix/auth-refresh-clock",
    readThroughTurn: 1,
  },
  {
    id: "web-vite",
    projectId: "circus",
    title: "Which Vite version does web use?",
    minutesAgo: 179,
    device: "devbox",
    ending: "idle",
  },
  {
    id: "quic-spike",
    projectId: "circus",
    title: "Spike: QUIC transport for the worker link",
    minutesAgo: 60 * 24 * 6,
    device: "devbox",
    ending: "read_only",
    followUp: "Paste the full packet capture of the failing handshake",
  },
  {
    id: "libvips",
    projectId: "palace",
    title: "Migrate thumbnailer to libvips",
    minutesAgo: 94,
    device: "palace-builder",
    ending: "broken",
    followUp: "Run the thumbnail benchmarks",
    readThroughTurn: 1,
  },
  {
    id: "palace-new",
    projectId: "palace",
    title: "Add a health check endpoint",
    minutesAgo: 30,
    device: "eric-mbp",
    ending: "stopped_tool",
    followUp: "Run the server's tests",
    command: "go test ./...",
  },
  {
    id: "dotfiles-go",
    projectId: "toolbox",
    title: "Rewrite the dotfiles installer in Go",
    minutesAgo: 60 * 26,
    device: "eric-win",
    ending: "interrupted",
    followUp: "Rewrite install.sh in Go",
  },
  {
    id: "e2e-speedup",
    projectId: "circus",
    title: "Speed up the end-to-end suite",
    minutesAgo: 12,
    device: "devbox",
    ending: "bgtasks",
    followUp: "Run the e2e suite and go vet in the background, and start the dev server",
    leased: true,
    readThroughTurn: 2,
  },
  {
    id: "golangci-v2",
    projectId: "toolbox",
    title: "Bump golangci-lint to v2",
    minutesAgo: 60 * 50,
    device: "devbox",
    ending: "idle",
  },
]

/**
 * Sessions that wait, one for most reasons a session can't be leased (the
 * mock's `?mock=queue` mode, which also changes workers and providers:
 * see `addQueueDemo`). "Team proxy" is limited to one session then, which
 * `proxy-holder` holds.
 */
export const queueDemoSessions: SeedSession[] = [
  {
    id: "proxy-holder",
    projectId: "circus",
    title: "Profile the event list rendering",
    minutesAgo: 12,
    device: "devbox",
    ending: "idle",
    leased: true,
  },
  {
    id: "queue-full",
    projectId: "circus",
    title: "Add a dark mode screenshot test",
    minutesAgo: 5,
    device: "devbox",
    ending: "queued",
    followUp: "Now cover the Chinese catalog too",
  },
  {
    id: "queue-model",
    projectId: "toolbox",
    title: "Port the release script to Go",
    minutesAgo: 6,
    device: "devbox",
    ending: "queued",
    followUp: "Keep the flags as they are",
    model: "claude-sonnet-5-5",
    effort: "high",
  },
  {
    id: "queue-no-provider",
    projectId: "palace",
    title: "Tune the image cache size",
    minutesAgo: 7,
    device: "palace-builder",
    ending: "queued",
    followUp: "Try 512 MiB",
  },
  {
    id: "queue-secrets",
    projectId: "palace",
    title: "Summarize last week's crash reports",
    minutesAgo: 8,
    device: "eric-mbp",
    ending: "queued",
    followUp: "Group them by module",
    model: "claude-sonnet-5-5",
  },
  {
    id: "queue-quota",
    projectId: "circus",
    title: "Draft the v0.3 release notes",
    minutesAgo: 4,
    device: "devbox",
    ending: "queued",
    followUp: "Group the changes by component",
    model: "claude-fable-5-2",
    remote: true,
  },
  {
    id: "queue-offline",
    projectId: "toolbox",
    title: "Clean up the PowerShell profile",
    minutesAgo: 9,
    device: "eric-win",
    ending: "queued",
    followUp: "Remove the unused aliases",
  },
]

/**
 * Sessions whose worker lost its connection as the page loaded (the mock's
 * `?mock=worker` mode): one in the middle of a turn, one idle. The worker
 * doesn't come back, so each lease ends a minute after the disconnect (the
 * longest a server lease can last), interrupting the running turn.
 */
export const workerDemoSessions: SeedSession[] = [
  {
    id: "worker-gone-running",
    projectId: "circus",
    title: "Run the full end-to-end suite",
    minutesAgo: 0,
    device: "devbox",
    ending: "running",
    followUp: "Run it again with the race detector",
    leased: true,
    workerDisconnectedSecondsAgo: 0,
  },
  {
    id: "worker-gone-idle",
    projectId: "palace",
    title: "Check the nightly backup logs",
    minutesAgo: 1,
    device: "palace-builder",
    ending: "idle",
    leased: true,
    workerDisconnectedSecondsAgo: 0,
  },
]

/** Topics the bulk demo sessions are named after (`manySessions`, `archivedSessions`). */
const BULK_TOPICS = [
  "Tidy the config loader",
  "Bump the Go toolchain",
  "Trace the slow login",
  "Write the release notes",
  "Shorten the CI cache keys",
  "Split the worker package",
  "Add retries to the uploader",
  "Rename the device flags",
  "Profile the event list",
  "Clean up stale branches",
  "Document the backup steps",
  "Check the TLS settings",
]

/**
 * More sessions than the sidebar shows for one project: 14 idle ones in
 * circus, an hour apart from a day ago (the mock's `?mock=many` mode).
 */
export const manySessions: SeedSession[] = Array.from({ length: 14 }, (_, i) => ({
  id: `many-${i + 1}`,
  projectId: "circus",
  title: `${BULK_TOPICS[i % BULK_TOPICS.length]} (${i + 1})`,
  minutesAgo: 60 * (24 + i),
  device: "devbox",
  ending: "idle" as const,
}))

/**
 * An unread session whose unread part is taller than a screen: read through
 * its first two turns, then four more with long replies (the mock's
 * `?mock=unread` mode).
 */
export const unreadDemoSessions: SeedSession[] = [
  {
    id: "unread-long",
    projectId: "circus",
    title: "Write up the worker protocol",
    minutesAgo: 3,
    device: "devbox",
    ending: "long",
    readThroughTurn: 2,
  },
]

/**
 * Archived sessions enough for several pages: 120 idle ones in palace, a
 * few hours apart from three days ago (the mock's `?mock=archived` mode).
 */
export const archivedSessions: SeedSession[] = Array.from({ length: 120 }, (_, i) => ({
  id: `archived-${i + 1}`,
  projectId: "palace",
  title: `${BULK_TOPICS[i % BULK_TOPICS.length]} #${i + 1}`,
  minutesAgo: 60 * (72 + 5 * i),
  device: "palace-builder",
  ending: "idle" as const,
}))

/**
 * A remote-mode session (the mock's `?mock=remote` mode): its file and
 * shell tools ran on the device, by their MCP names and by the native
 * names aliased to them, and a push waits for approval.
 */
export const remoteDemoSessions: SeedSession[] = [
  {
    id: "remote-importer",
    projectId: "circus",
    title: "Remote demo: tidy up the screenshot importer",
    minutesAgo: 4,
    device: "eric-mbp",
    ending: "device",
    followUp: "Tidy up tools/importer and run its tests",
    remote: true,
  },
]

/**
 * Sessions with a prompt cache in each state the composer shows, and the
 * keepalive in each of its states (the mock's `?mock=cache` mode): every
 * one in circus on devbox, its first message saying what it shows. Those
 * kept alive were last active long before their cache's lifetime.
 */
export const cacheDemoSessions: SeedSession[] = (
  [
    ["cache-counting", "Cache demo: 51 minutes left, keepalive off", 8, { expiresIn: 51 * 60 + 30 }],
    ["cache-short", "Cache demo: 5-minute tier, keepalive off", 0, { expiresIn: 4 * 60 + 10, ttl: "5m" }],
    ["cache-last-minute", "Cache demo: expires in under a minute", 59, { expiresIn: 45 }],
    ["cache-expired", "Cache demo: expired", 80, { expiresIn: -20 * 60 }],
    [
      "cache-scheduled",
      "Keepalive demo: scheduled",
      130,
      { expiresIn: 48 * 60, keepalive: true, state: "scheduled", nextIn: 38 * 60, attempts: ["ok", "ok"] },
    ],
    [
      "cache-running",
      "Keepalive demo: running",
      110,
      { expiresIn: 9 * 60, keepalive: true, state: "running", nextIn: -1, attempts: ["ok"] },
    ],
    [
      "cache-first-resume",
      "Keepalive demo: waiting for the first resume",
      20,
      { expiresIn: 40 * 60, keepalive: true, state: "waiting", prefixStable: false },
    ],
    [
      "cache-next-turn",
      "Keepalive demo: waiting for the next turn",
      65,
      { expiresIn: -5 * 60, keepalive: true, state: "waiting" },
    ],
    [
      "cache-limit",
      "Keepalive demo: stopped at its limit",
      20 * 60 + 30,
      { expiresIn: 30 * 60, keepalive: true, state: "stopped", stopReason: "limit", attempts: ["ok", "ok", "ok"] },
    ],
    [
      "cache-prefix",
      "Keepalive demo: stopped, prefix changed",
      55,
      { expiresIn: 55 * 60, keepalive: true, state: "stopped", stopReason: "prefix_changed", attempts: ["ok", "prefix_changed"] },
    ],
    [
      "cache-missed",
      "Keepalive demo: stopped, missed",
      125,
      { expiresIn: -3 * 60, keepalive: true, state: "stopped", stopReason: "missed", attempts: ["failed", "canceled", "missed"] },
    ],
    [
      "cache-provider",
      "Keepalive demo: stopped, provider unavailable",
      61,
      { expiresIn: -60, keepalive: true, state: "stopped", stopReason: "provider_unavailable" },
    ],
  ] as const
).map(([id, title, minutesAgo, cache]) => ({
  id,
  projectId: "circus",
  title,
  minutesAgo,
  device: "devbox",
  ending: "idle" as const,
  cache: { ...cache, attempts: "attempts" in cache ? [...cache.attempts] : undefined },
}))
