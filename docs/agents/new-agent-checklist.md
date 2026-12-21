# Adding an agent kind: checklist

English | [中文](new-agent-checklist.zh.md)

circus runs two agent kinds today: Claude Code (through the Claude Agent
SDK) and Codex (through `codex app-server`). This checklist lists what a
new kind has to support, layer by layer, with where each item lives for
the two existing kinds. Use it to scope the work before starting, and to
check nothing was skipped before calling the kind done.

For each item, decide one of: support it, or turn it off for the new kind
and say so in the docs (for example Codex's native sub-agents are turned
off, and only Claude has prompt-cache keepalive).

## Install and run

1. **Install and version.** Each worker installs and removes agents on the
   Web page's instruction, with a pinned version, download URL and
   integrity; a generated manifest describes the package.
   Claude: `worker/src/agents/claude-code.generated.ts`. Codex:
   `worker/src/agents/codex.generated.ts`. Both: `worker/src/agents/manager.ts`,
   `worker/src/agents/install.ts`. Add an upgrade section to
   [sdk-upgrade.md](sdk-upgrade.md).
2. **Provider kind and credentials.** A provider kind, its credential
   schemes (API key, subscription login), how the control plane stores and
   delivers them, and what a credential change invalidates (usage windows,
   reports from leases started before it). A subscription login that only
   one process may refresh binds the provider to one worker and needs a
   login flow started from the Web and run on that worker.
   `internal/controlplane/providers/`; Codex login:
   `worker/src/codex/login.ts`, `web/src/components/model-providers/codex-login.tsx`.
3. **Model catalog.** Per worker and provider, the models offered with
   their supported efforts and speed tiers (`ModelsReport`). The scheduler, the lease
   gate and the model pickers use only these reports.
   Claude: `worker/src/runner/model-probe.ts`. Codex: `worker/src/codex/discovery.ts`.
4. **Quota windows.** Usage windows, including per-model windows, for hard
   exclusion, quota ranking and the `usage` tool.
   Claude: `rate_limit_event` in `worker/src/runner/runner.ts`. Codex:
   `account/rateLimits` in `worker/src/codex/discovery.ts`.
   Control plane: `internal/controlplane/sessions/scheduler.go`.
5. **Session runner.** Lease, taking inputs, steer and NOW semantics,
   interrupt and stop, turn reports and the RESULT event, per-turn usage,
   mapping failures to release reasons.
   Claude: `worker/src/runner/runner.ts`. Codex: `worker/src/runner/codex.ts`.
   Shared: `worker/src/runner/session-core.ts`.
6. **Processes.** Process tree and exec guard, a private home per
   provider (never the user's global config), request deadlines, and when
   a shared process is retired.
   Claude: `worker/src/agents/claude-env.ts`. Codex: `worker/src/codex/processes.ts`.

## Session state and scheduling

7. **Thread persistence.** The agent's own history must be stored in the
   control plane's session transcript so a session can resume on any
   worker or provider, and so cold storage can pack it. Without it the
   session has to stay on one worker.
   Claude: the SDK's `SessionStore`, adapter `worker/src/runner/store.ts`.
   Codex: rollout upload and rebuild under subpath `codex-rollout`,
   `worker/src/runner/codex-rollout.ts`.
8. **Scheduling rules.** Main sessions and agents share the
   [creation placement rule](../wire/sessions.md#local-mode). Check worker
   eligibility and which quota windows apply when choosing the mode.
   Document how the kind prefers a provider and worker on subsequent leases
   (Claude: cache affinity while the prompt cache is valid; Codex: its
   last provider and worker, then that provider on any worker), providers
   bound to one worker, and prompt-cache keepalive (Claude only, on a
   provider offering the cache's model:
   `worker/src/runner/keepalive.ts`). `internal/controlplane/sessions/scheduler.go`.
9. **Native sub-agents and background tasks.** Either persist and show
   them, or turn them off. Claude's sub-agent transcripts are SessionStore
   subpaths; Codex's native multi-agent is off. Background tasks:
   `worker/src/runner/bgtasks.ts`.
10. **Cold storage.** Packing works for any transcript; the 30-day clear
    (`internal/controlplane/coldstorage/clear.go`) needs a branch that
    recognises the kind's tool output, both in the transcript and in the
    stored Web events. Codex clears tool results in `codex-rollout`
   response items, completed items and compaction checkpoints, plus
   command output, MCP results and patch diffs in stored Codex cards.

## circus features

11. **circus tools.** Mount agent tools (`agent_create`, `agent_send`,
    `agent_stop`, `agent_shutdown`, `agent_list`, `usage`) only for
    orchestrators. Every main session gets `team`, `session_send` and
    `session_read`. Mount issue tools when `Lease.issues` is set, as
    captured from the project's Ledger and issues switch at main session
    creation and inherited by agents. Pick a mount
    (Claude: in-process SDK MCP server; Codex: worker-local HTTP MCP,
    `worker/src/codex/mcp.ts`), block mutating tools in read-only
    sessions and expose attachment tools only to main sessions. Uploads require no approval.
    `worker/src/library/index.ts`, `worker/src/agent-tools.ts`, `worker/src/issue-tools.ts`.
12. **Message attachments.** Before a user message reaches the CLI, have
    the device download its attachments in order to
    `.circus/attachments/<attachment id>/v<version>/<name>` under the
    session's start directory, inline small images within the per-message
    budget, append the note listing names, paths and failures, emit
    `ATTACHMENT_TRANSFER` around the transfer, and let Stop cancel it.
    Call `LibraryTools.deliver` (`worker/src/library/index.ts`) and cancel
    with its `interrupt`. Claude: `#takeInputs` and `#checkInterrupt` in
    `worker/src/runner/runner.ts`. Codex: `#content` and `#interruptTurn`
    in `worker/src/runner/codex.ts`. See
    [Delivering message attachments](../features/library-attachment.md#delivering-message-attachments)
    and [Attachment delivery](../wire/turns.md#attachment-delivery).
13. **Project context.** Which instruction files the agent reads
    (CLAUDE.md, AGENTS.md), how circus instructions are injected,
    environment updates, history-gap notices and peer notes.
    `worker/src/runner/project-context.ts`, `worker/src/runner/notes.ts`.
14. **Project memory** (`worker/src/runner/memory.ts`) and **Ledger**
    (`worker/src/runner/ledger.ts`, snapshot paths in
    `internal/controlplane/sessions/snapshot_paths.go`).
15. **Remote mode.** Running the agent's tools on the user's device.
    Claude: circus device tools, `worker/src/runner/device.ts`. Codex:
    native `exec-server` tunnel, `worker/src/codex/tunnel.ts`,
    `internal/controlplane/codextunnel/`.
16. **Permissions, approvals, questions.** The kind's own permission modes,
    one to one (no unified circus set), approval and question cards, plan
    mode. Claude: `canUseTool` in `worker/src/runner/runner.ts`,
    `worker/src/runner/approvals.ts`, `web/src/lib/permission-mode.ts`.
    Codex uses full access, ask or Guardian auto-review. Ask-mode
    requests and native `request_user_input` questions use the same
    asynchronous approval and answer queues. See
    [Codex settings and approvals](../wire/sessions.md#codex-session-settings-and-approvals).
17. **Main session and agent roles.** CreateSession and `agent_create`
    pick the kind from a live model report
    (`internal/controlplane/webapi/agent_link.go`). Orchestrators of
    both kinds can create agents of either kind. Agent views are read-only,
    and each `agent_stopped` input reaches the parent as a guarded
    [runtime notification](../features/notifications.md) with an `<agent-notification>` body.
    `session_read` needs a renderer for the kind
    (`internal/controlplane/webapi/agent_read_codex.go`).

## Web

18. **Renderer.** The kind's native events, tool cards (including circus
    tool cards), usage, the context ring, and notices (compaction, retries,
    rate limits) as notes. Claude: `web/src/components/session/tool-call.tsx`.
    Codex: `web/src/components/session/codex-item.tsx`,
    `web/src/lib/session-events/codex.ts`.
19. **Providers page.** Provider form, login UI, models per worker, quota
    windows. `web/src/components/model-providers/`.
20. **Composer.** Model, effort and speed pickers, the kind's permission
    selector, attachments and images if supported.

## Tests and tooling

21. **Test doubles.** The Go fake worker must emulate the kind
    (`internal/testutil/fakeworker/`, e2e tests rely on it); the Web mock
    needs seed data and state panel entries (`web/src/api/mock/`,
    `web/src/dev/states/`); add an integration test against the real
    binary or a fake model API (for example `worker/test/codex-remote.test.ts`).
22. **Text and docs.** i18n in English and Chinese, `docs/architecture.md`,
    `docs/wire/`, the kind's README.
