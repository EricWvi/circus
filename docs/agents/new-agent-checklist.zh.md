# 添加 agent 类型：清单

[English](new-agent-checklist.md) | 中文

circus 目前运行两种 agent 类型：Claude Code（通过 Claude Agent SDK）和 Codex（通过 `codex app-server`）。本清单逐层列出新的类型必须支持什么，以及每个条目在两种现有类型中的位置。用它来在开始前界定工作范围，并在宣布该类型完成前检查没有遗漏。

对每个条目，决定以下之一：支持它，或为新类型关闭它并在文档中说明（例如 Codex 的原生 sub-agent 被关闭，只有 Claude 有提示缓存保活）。

## 安装与运行

1. **安装与版本。** 每个 worker 根据 Web 页面的指示安装和移除 agent，具有固定的版本、下载 URL 和完整性；生成的清单描述该包。
   Claude：`worker/src/agents/claude-code.generated.ts`。Codex：
   `worker/src/agents/codex.generated.ts`。两者：`worker/src/agents/manager.ts`、
   `worker/src/agents/install.ts`。向
   [sdk-upgrade.zh.md](sdk-upgrade.zh.md) 添加升级章节。
2. **提供方类型与凭据。** 一个提供方类型、其凭据方案（API key、订阅登录）、控制面如何存储和传递它们，以及凭据更改会使什么失效（使用窗口、在更改之前启动的租约发出的报告）。只有一个进程可以刷新的订阅登录会将提供方绑定到一个 worker，并需要一个从 Web 启动、在该 worker 上运行的登录流程。
   `internal/controlplane/providers/`；Codex 登录：
   `worker/src/codex/login.ts`、`web/src/components/model-providers/codex-login.tsx`。
3. **模型目录。** 按 worker 和提供方，提供其 effort 和快速层级的模型（`ModelsReport`）。调度器、租约门和模型选择器只使用这些报告。
   Claude：`worker/src/runner/model-probe.ts`。Codex：`worker/src/codex/discovery.ts`。
4. **配额窗口。** 使用窗口，包括按模型窗口，用于硬性排除、配额排名和 `usage` 工具。
   Claude：`worker/src/runner/runner.ts` 中的 `rate_limit_event`。Codex：
   `worker/src/codex/discovery.ts` 中的 `account/rateLimits`。
   控制面：`internal/controlplane/sessions/scheduler.go`。
5. **会话运行器。** 租约、接收输入、steer 和 NOW 语义、中断和停止、轮次报告和 RESULT 事件、每轮使用量、将失败映射到释放原因。
   Claude：`worker/src/runner/runner.ts`。Codex：`worker/src/runner/codex.ts`。
   共享：`worker/src/runner/session-core.ts`。
6. **进程。** 进程树和 exec guard、每个提供方一个私有 home（绝不是用户的全局配置）、请求截止时间，以及共享进程何时退役。
   Claude：`worker/src/agents/claude-env.ts`。Codex：`worker/src/codex/processes.ts`。

## 会话状态与调度

7. **线程持久化。** agent 自己的历史必须存储在控制面的会话 transcript 中，以便会话可以在任何 worker 或提供方上恢复，也便于冷存储打包它。没有它，会话必须留在一个 worker 上。
   Claude：SDK 的 `SessionStore`，适配器 `worker/src/runner/store.ts`。
   Codex：在子路径 `codex-rollout` 下上传和重建 rollout，
   `worker/src/runner/codex-rollout.ts`。
8. **调度规则。** 主会话和 agent 共享[创建放置规则](../wire/sessions.zh.md#本机模式)。在选择模式时检查 worker 资格和哪些配额窗口适用。记录该类型在后续租约中如何偏好提供方和 worker（Claude：提示缓存有效时的缓存亲和性；Codex：其最近的提供方和 worker，然后任意 worker 上的该提供方）、绑定到一个 worker 的提供方，以及提示缓存保活（仅 Claude，在提供缓存模型的提供方上：
   `worker/src/runner/keepalive.ts`）。`internal/controlplane/sessions/scheduler.go`。
9. **原生 sub-agent 和后台任务。** 要么持久化并显示它们，要么关闭它们。Claude 的 sub-agent transcript 是 SessionStore 子路径；Codex 的原生 multi-agent 是关闭的。后台任务：
   `worker/src/runner/bgtasks.ts`。
10. **冷存储。** 打包适用于任何 transcript；30 天的清除（`internal/controlplane/coldstorage/clear.go`）需要一个能识别该类型工具输出的分支，既在 transcript 中也在存储的 Web 事件中。Codex 在 `codex-rollout` 响应项、已完成项和压缩检查点中，以及存储的 Codex 卡片中的命令输出、MCP 结果和补丁 diff 中清除工具结果。

## circus 功能

11. **circus 工具。** 仅为编排者挂载 agent 工具（`agent_create`、`agent_send`、`agent_stop`、`agent_shutdown`、`agent_list`、`usage`）。所有主会话都获得 `team`、`session_send` 和 `session_read`。仅在 `Lease.issues` 为真时挂载 issue 工具。该值来自主会话创建时项目的 Ledger 与 issue 开关，agent 继承主会话的值。选择一个挂载点（Claude：进程内 SDK MCP 服务器；Codex：worker 本地 HTTP MCP，`worker/src/codex/mcp.ts`），在只读会话中阻止变更型工具，只向主会话提供附件工具，上传无需审批。
    `worker/src/library/index.ts`、`worker/src/agent-tools.ts`、`worker/src/issue-tools.ts`。
12. **消息附件。** 用户消息交给 CLI 之前，先让设备按顺序把它的附件下载到会话起始目录下的 `.circus/attachments/<attachment id>/v<version>/<name>`，在每条消息的预算内内联小图像，附上列出名称、路径和失败的备注，在传输前后发出 `ATTACHMENT_TRANSFER`，并让 Stop 能取消传输。
    调用 `LibraryTools.deliver`（`worker/src/library/index.ts`），用它的 `interrupt` 取消。Claude：`worker/src/runner/runner.ts` 中的 `#takeInputs` 和 `#checkInterrupt`。Codex：`worker/src/runner/codex.ts` 中的 `#content` 和 `#interruptTurn`。参见
    [投递消息附件](../features/library-attachment.zh.md#投递消息附件)和[附件投递](../wire/turns.zh.md#附件投递)。
13. **项目上下文。** agent 读取哪些指令文件（CLAUDE.md、AGENTS.md）、circus 指令如何注入、环境更新、历史缺口通知和同级备注。
    `worker/src/runner/project-context.ts`、`worker/src/runner/notes.ts`。
14. **项目 memory**（`worker/src/runner/memory.ts`）和 **Ledger**
    （`worker/src/runner/ledger.ts`，快照路径在
    `internal/controlplane/sessions/snapshot_paths.go`）。
15. **远程模式。** 在用户设备上运行 agent 的工具。
    Claude：circus 设备工具，`worker/src/runner/device.ts`。Codex：
    原生 `exec-server` 隧道，`worker/src/codex/tunnel.ts`、
    `internal/controlplane/codextunnel/`。
16. **权限、批准、问题。** 该类型自己的权限模式，一对一（没有统一的 circus 集合）、批准和问题卡片、计划模式。Claude：`worker/src/runner/runner.ts` 中的 `canUseTool`、
    `worker/src/runner/approvals.ts`、`web/src/lib/permission-mode.ts`。
    Codex 使用完全访问、ask 或 Guardian 自动审查。Ask 模式请求和原生 `request_user_input` 问题使用相同的异步批准和回答队列。参见
    [Codex 设置与批准](../wire/sessions.zh.md#codex-会话设置与审批)。
17. **主会话与 agent 角色。** CreateSession 和 `agent_create`
    从实时模型报告中选择类型
    （`internal/controlplane/webapi/agent_link.go`）。两种类型的编排者都可以创建任一类型的 agent。Agent 视图是只读的，主会话收到的 `agent_stopped` 是带提示语的[运行时通知](../features/notifications.zh.md)，正文用 `<agent-notification>` 标记。
    `session_read` 需要该类型的渲染器
    （`internal/controlplane/webapi/agent_read_codex.go`）。

## Web

18. **渲染器。** 该类型的原生事件、工具卡片（包括 circus 工具卡片）、使用量、上下文环，以及作为备注的通知（压缩、重试、速率限制）。Claude：`web/src/components/session/tool-call.tsx`。
    Codex：`web/src/components/session/codex-item.tsx`、
    `web/src/lib/session-events/codex.ts`。
19. **提供方页面。** 提供方表单、登录 UI、按 worker 的模型、配额窗口。`web/src/components/model-providers/`。
20. **编辑器。** 模型和 effort 选择器、该类型的权限选择器、快速切换、附件和图像（如果支持）。

## 测试与工具

21. **测试替身。** Go fake worker 必须模拟该类型
    （`internal/testutil/fakeworker/`，e2e 测试依赖它）；Web mock
    需要种子数据和状态面板条目（`web/src/api/mock/`、
    `web/src/dev/states/`）；添加一个针对真实二进制或假模型 API 的集成测试（例如 `worker/test/codex-remote.test.ts`）。
22. **文本与文档。** 英文和中文的 i18n、`docs/architecture.md`、
    `docs/wire/`、该类型的 README。
