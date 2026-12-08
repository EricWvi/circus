# Codex app-server in the worker

The worker installs the native Codex version pinned in its npm dependencies. It
runs one stdio app-server per provider and gives it a private directory under
the worker's persistent data directory. The directory holds ChatGPT credentials and thread
rollouts. API-key providers authenticate through JSON-RPC and use ephemeral
credential storage.

## Session runner API

1. Fetch the lease's `GetLaunchEnv` before starting or resuming a thread. Pass its
   `LaunchEnv` to `CodexProcesses.acquire(launch, signal?)` to get a
   `{ client, release, superseded }` handle. A newer provider configuration
   signals the previous handles and waits for them to drain. Sessions release
   idle leases promptly and active leases at turn end. The acquisition signal
   cancels the wait for the handle.
2. Use `client.request(method, params?)` for JSON-RPC calls. The account and
   discovery methods infer their result types. For other methods use
   `client.request<Result>(method, params)`. A request has a two-minute
   deadline. The client retires on a timeout or if its process exits.
3. Subscribe with `client.onThreadNotification(threadId, listener)` and
   `client.handleServerRequest(threadId, method, handler)`. Both return a
   function to remove the registration. Notifications carry the raw
   `{ method, params }` envelope. Each session buffers its own events within
   a fixed budget. Register handlers before starting a turn. Use an undefined
   thread ID for server requests with no thread.
4. Use `client.onRetired(listener)` to end active turns with an error. This
   listener fires immediately if the process already retired. Call `release()`
   when finished using the process, including on failure. A session keeps
   its thread subscribed and holds the handle for its lease or until process
   retirement. At lease release, wait for `thread/unsubscribe` before
   reporting the release. A fresh process restores the thread by ID and
   reconciles completed user messages from a bounded set of recent history
   pages before sending more input.

The idle process lifetime is five minutes. Retired processes are stopped and
their replacements wait for exit. The client keeps an 8 KiB local stderr tail
for diagnosis. Treat the tail and native payloads as sensitive.

## Regenerating the bindings

Run `npm ci` at the repository root, then
`npm -w @circus/worker run codex:protocol`. The script runs the pinned native
binary's `codex app-server generate-ts --experimental` and copies the selected
types and their dependencies into `protocol/`. Add any new root types to
`worker/scripts/codex-protocol.mjs` and regenerate. The script adds Node ESM
import extensions to the generated TypeScript.
