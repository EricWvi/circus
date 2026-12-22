# Claude Code：circus 笔记

[English](claude-code.md) | 中文

这里记录我们对 Claude Code 的了解中，circus 持续支持它需要用到的部分。只收会影响三件事的事实：worker 怎样启动 CLI、什么内容进入模型的上下文、提示缓存能不能命中。一般性的 Claude Code 文档不放在这里。Codex 的对应笔记是 [codex.zh.md](codex.zh.md)。

Opus 5.6 的安全分类器拦下请求时 CLI 怎么做（按 `switchModelsOnFlag` 回退到其他模型或直接拒绝），见 [claude-code-safeguards.zh.md](claude-code-safeguards.zh.md)。

除非另有说明，下面的事实都是 2026-12-12 测得的：Claude Code 2.1.330（Agent SDK 0.3.330），由 worker 真实的 `SessionRunner` 启动，对着一个记录每个请求的假 Messages API。worker 现在固定使用 Claude Code 2.1.358（Agent SDK 0.3.358）。升级时重跑了请求抓取，提示前缀仍然一致；circus 注入的文字里，只有远程 Bash 和 Read 工具说明中的三句话跟着工具现在的行为改了。这里的事实没有逐条重测（见 [0.3.358 升级记录](sdk-upgrades/claude-agent-sdk-0.3.358.md#model-requests)，英文）。

## 原则：控制加载环节，而不是内容

CLI 发出的大部分内容 circus 控制不了。系统提示、内置工具和它们的描述、skills 列表和各种 reminders，每个 Claude Code 版本都会变，不同凭据类型下也不一样（见下文"API key 和 OAuth"）。锁定版本和 [sdk-upgrade.md](sdk-upgrade.md) 里的升级检查能让这些变化被看见，但阻止不了。

circus 能控制的是 CLI 从哪些输入加载：环境变量、`HOME` 和 `CLAUDE_CONFIG_DIR`、setting sources、MCP 配置、hooks、工作目录及其上级目录，以及 circus 自己追加的系统提示。只有两个请求的前缀逐字节相同时，提示缓存才会命中，保活才有意义。所以规则是：**延续同一段对话的每个 CLI 进程，都必须从相同的输入加载**。这包括主 CLI 跨重启和跨租约、本机模式和远程模式，以及保活 fork。来自用户机器的东西（真实的 `~/.claude`、`~/.claude.json`、项目上级目录里的 CLAUDE.md）都是 circus 控制不了的输入，不应加载。

## 请求结构

会话的第一个请求是一个 `POST /v1/messages?beta=true`（流式）。在它之前不发任何辅助请求（比如生成标题）。按顺序：

- **`tools`**：直接加载的工具（主会话 13 个：Agent、AskUserQuestion、Bash、Edit、Read、Write、ListAgents、ReportFindings、ScheduleWakeup、Skill、ToolSearch、Workflow，以及一个 `defer_loading` 占位）。其余工具，包括 circus 的 MCP 工具，都是延迟加载：上下文里只有名字，模型通过 ToolSearch 加载定义。工具定义约占第一个请求的 58%。
- **`system`**：三个文本块。
  1. 计费头 `x-anthropic-billing-header: cc_version=…; cc_entrypoint=sdk-ts;`，不带 `cache_control`。
  2. SDK 的身份行。
  3. 主提示，后面接 circus 的追加内容（见下文）。
- **`messages[0]`**（user）：几个 `<system-reminder>` 块，分别是原生自动记忆（快照可写时的 `MEMORY.md`）、启用时的原生 Git 状态和署名规则，接着是项目指令、远程模式的设备块，最后是用户的原始输入。
- **`messages[1]`**（role `system`，一条会话中系统消息）：环境（cwd、平台、模型）、延迟工具名、子 agent 类型、skills 列表（约 2.3k tokens）、权限模式说明和日期。

body 里受 circus 影响的其他字段：`model`、`output_config.effort`（会话的推理强度，未指定时控制面填入 `medium`），以及 `safeguards`。`safeguards` 里有权限模式、cwd、`HOME` 和 allow、deny 规则（circus 的 `allowedTools` 在这里以来源 `cliArg` 出现）。

worker 将[运行时通知](../features/notifications.zh.md)放在用户消息里，每条用一个 `<system-reminder>` 包装。Claude 可能在合成消息的包装外加一行 `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`。

## 提示缓存

CLI 用 `cache_control: {"type": "ephemeral"}` 在 `system[1]`、`system[2]` 和 `messages[1].content[0]` 上设缓存断点。一个断点缓存从开头到它所在块（含）的前缀，顺序是 `tools`、`system`、`messages`。`ephemeral` 是唯一的类型，缓存在 TTL 内没被再次读取就会过期。

- 用 OAuth token 时，断点带 `ttl: "1h"`（以及 `extended-cache-ttl-2025-04-11` beta）。用 API key 时没有 `ttl`，即 5 分钟。保活间隔要按实际发出的 TTL 来定。
- `tools` 排在最前，所以直接加载的工具只要有差异（比如某个 MCP 服务器的工具没被延迟加载），整段缓存都不命中。延迟工具名、skills 或环境有差异，从 `messages[1]` 起不命中。
- circus 的追加内容在 `system[2]` 里，在一个 CLI 进程的生命期内不变；改了它，`system[1]` 之后全部不命中。

CLI 的主提示里有一句："The system may send updates, reminders, or modifications to rules via mid-conversation system turns."。这种消息是 `messages` 里的一条 `role: "system"` 消息，不是顶层 `system` 字段。API 只接受它跟在 user 消息后面，并且是最后一条消息或后面紧跟 assistant 回复。所以它总是追加在对话当前的末尾，前面的字节一个都不变：缓存照样命中，从下一个请求起这条新消息也成为前缀的一部分。第一个请求的 `messages[1]` 就是这样一条消息。keepalive 采集检查了同一会话在配置不变时的两轮请求，未覆盖新加载的延迟工具和环境更新。

会话中途修改系统提示词会让缓存从 `system[2]` 起失效。circus 通过工具结果和后续用户消息传递[审批与提问](../features/approvals.zh.md)的内容。发起工具审批时，`canUseTool` 会告诉模型已请用户审批。如果 Claude Code 在回调前就拦下调用，模型会收到原本的拒绝结果，circus 不会发起审批。切换权限模式时，系统提示词保持不变。

## circus 追加的内容

worker 在 `worker/src/prompts/` 中统一生成两种 CLI 的提示。Claude Code 在 `claude_code` 预设后依次追加 Ledger、附件、远程模式的固定 `# Device` 规则、身份和记忆，各段用空行分隔，跳过缺失的段落。

每个主会话都收到协作说明和 `team`、`session_send`、`session_read` 工具。编排者还收到 agent 管理说明和 `agent_create`、`agent_send`、`agent_stop`、`agent_shutdown`、`agent_list`、`usage` 工具。Agent 会话没有这两组工具。agent 结束一轮时向主会话汇报，由主会话决定是否转告其他主会话。

Issue 工具和身份段的 issue 说明取决于会话记录的 **Ledger 与 Issue** 开关值。提示词仅在有 Ledger 路径时要求在 Ledger 中记录决策。

Claude Code 根据已挂载的工具组设置 `allowedTools` 和相应的子代理 hook 匹配规则。

CLI 记录的第一条用户消息带有[项目指令](../features/project-instructions.zh.md)。本机由 worker 直接读取，远程由 daemon 通过 `project_context` 返回。两端都从 Git 顶层逐级读到起始目录，每一级先读 `CLAUDE.md`，再读 `.claude/CLAUDE.md`。恢复会话和保活分叉时，CLI 原样重放记录里的文字。保存的系统提示不含项目文件内容。

在[远程模式](../features/remote-mode.zh.md)下，设备提醒紧跟在项目指令块之后。恢复租约时，worker 先探测 Git 仓库，再在后台获取完整状态，供钩子和子代理使用。主对话仍重放最初记录的快照。原生环境和日期消息仍描述 worker。

两种模式都注册了匹配 `compact|clear` 的 `SessionStart` 钩子，在自动压缩、`/compact` 或 `/clear` 后重新读取项目指令。命令钩子读取由 worker 原子替换的私有文件。SDK 回调把长指令拆成每段最多 10,000 个 UTF-16 码元，让 CLI 保留全文。`/clear` 之后，主 CLI 和保活分叉都只重放清空以来的对话和钩子输出。worker 会在同步回来的对话记录里查找用户消息中的提醒块或钩子附件。未确认送达时，下一条输入会重试。

CLI 子代理（Explore、Plan、general-purpose 等）经 `SubagentStart` 拿到的是更少的上下文。它们拿到的是启动、压缩或清空时最近一次读取的项目指令，远程模式下还在其前面依次加上固定规则和当前租约的设备提醒。它们把结果交给上级 CLI，所以不注入身份说明，Ledger、附件、记忆这几段也都不带。它们能调用主线程的 circus 工具，但 PreToolUse hook 会拒绝任何子代理的 issue 写入和 agent 写操作（"Subagents cannot change issues or manage agents. Report back to your parent, which can do it."），并拒绝 Explore、Plan 写文件和把 issue 导出到文件。

记忆可写时，worker 设置 `autoMemoryEnabled: true` 和 `autoMemoryDirectory`，由 Claude Code 加载原生自动记忆。circus 只在末尾追加收集器提示。记忆只读或没有目录时，worker 关闭原生自动记忆，不设置目录。

只要 Claude 会话 ID、记忆路径和只读标志相同，worker 就会在 CLI 重启和跨租约恢复时复用保存的只读索引。若 worker 没有保存的启动前缀，主进程启动时会从本地或设备读取当前索引。

有匹配的启动前缀时，保活分叉会逐字节复现 circus 追加的提示。记忆路径或只读标志变化时，worker 跳过分叉并报告 `PREFIX_CHANGED`。没有保存的前缀时，本地保活分叉会重新生成追加的提示，记忆只读时会重读索引。远程保活则跳过分叉并报告 `FAILED`。

只有记忆可写时才会加入收集器提示。记忆目录不能有子目录，最多存放 200 个 UTF-8 文件，每个文件最多 64 KiB，总计最多 2 MiB。文件名须匹配 `[A-Za-z0-9._-]+\.md`，不超过 255 字节，忽略大小写后不能重名。

对于 agent 和设置了 `snapshotPathsReadOnly` 的会话，两种 CLI 共用同一段只读记忆说明。circus 指明目录，说明如何读取和核实记忆，禁止写入，并附上截断后的 `MEMORY.md` 索引。只读索引为空或没有记忆路径时，省略记忆段。各场景的快照测试见 `worker/test/prompts.test.ts`，快照文件见 `worker/test/prompts/__snapshots__/`。

2026-12-12 在本次改动前实测，主会话中 circus 追加的提示约占 1.8k 个 token，计入 CLI 的 Memory 段和 circus 工具名后约占 2.8k 个 token。这些数据有待重新测量。

## 当前的加载来源

| 输入 | 本机主 CLI | 远程主 CLI | 保活 fork |
|---|---|---|---|
| `settingSources` | `[]` | `[]` | `[]` |
| `strictMcpConfig` | 开 | 开 | 继承主 CLI |
| 程序注册的钩子 | worker 钩子 | worker 钩子 | 无 |
| 工具列表 | CLI 预设 | 预设探测得到的固定列表 | 同主 CLI |
| 工作目录 | 项目目录 | 按会话固定的私有目录（`acquireRemoteDirectory`） | 同主 CLI |
| 设备信息 | 原生 | 首条写入记录的输入，压缩或清空时由钩子提供 | 重放对话记录 |
| 项目指令 | worker 读取，放入首条消息或由钩子补回 | daemon 读取，放入首条消息或由钩子补回 | 重放对话记录 |
| `HOME` | 不变 | 不变 | 不变 |
| `CLAUDE_CONFIG_DIR` | 新启动用共享目录，恢复用 SDK 暂存目录 | 同本机 | `<data>/claude-config` |

worker 以 0700 权限创建共享目录，覆盖继承的配置路径。目录内容只由 Claude Code 写入。恢复时，worker 将该目录中非符号链接的条目链接到 SDK 的临时转录目录。找到暂存的转录文件时，保活分叉使用固定配置路径。两种模式的主 CLI 恢复时都保留 SDK 暂存目录，以便 `/clear` 切换 CLI 会话 UUID 后继续镜像新 JSONL。请求中的 `rule_roots.userSettings` 元数据随之变化，提示前缀不变。模型探测使用固定路径，远程预设探测使用一次性目录。Git 和 SSH 仍可使用用户的主目录。

两种模式都不加载用户或项目的设置、钩子、技能、插件、`~/.claude.json`、项目的 `.mcp.json` 和项目根目录以上的指令。只有程序注册的 MCP 服务器可用。机器的托管设置仍然生效。只有远程模式禁用 Git 指令。保活分叉省略 worker 钩子，继承主 CLI 的严格 MCP 配置。移除 `disableAllHooks` 后，归一化请求没有变化。

### 已知限制

- **没有显式禁用 claude.ai connectors。** worker 既没设 `ENABLE_CLAUDEAI_MCP_SERVERS=false`，也没设 `disableClaudeAiConnectors`。提供方用的是长期 OAuth token（`CLAUDE_CODE_OAUTH_TOKEN`），它不会加载 connectors，所以只有将来某个提供方改用 claude.ai 登录凭据时才有影响。

## 上下文基准

以下数据采集于隔离输入之前。第一个请求占用的上下文（input 加 cache creation 加 cache read，真实 API，OAuth，2.1.330；未在 2.1.358 上重测）：

| 场景 | Tokens |
|---|---|
| 主会话，空 `HOME` | 19,355 |
| agent，空 `HOME` | 16,659 |
| 主会话，带用户的 `~/.claude` 配置 | 20,408 |

worker 的 `KIND_CONTEXT` 事件里的 `used_tokens` 和这些数字一致。agent 少约 2.7k tokens，主要因为没有 AskUserQuestion 工具（约 1.5k），以及 Ledger、Library 和身份提示更短。这些数字测于会话附件之前：当时 agent 有较短的 Library 段落，现在 agent 没有附件段落。同一个 body，`count_tokens` 接口的结果比真实请求多约 2.2k，只能用来比较相对大小。

## API key 和 OAuth

同样的启动方式，凭据不同，发出的请求也不同：

- OAuth 多 `oauth-2025-04-20` 和 `extended-cache-ttl-2025-04-11` 两个 beta，缓存断点带 1 小时 TTL。
- OAuth 多 RemoteTrigger 这个延迟工具和 `schedule` skill。
- ScheduleWakeup 的描述，API key 时按 5 分钟缓存写，OAuth 时按 1 小时缓存写。

检查升级时，要拿同一种凭据类型的抓包来比。

## 测量

`claude-remote-resume` 在租约之间修改 Git 历史，检查原设备块紧挨首条输入、恢复时逐字节重放且没有目录更新。`claude-remote-boundaries` 在 `/compact` 期间排入下一条输入，还覆盖 `/help`、`/clear` 和恢复。`claude-remote-auto` 在工具调用中报告 990,000 个输入令牌，触发轮次内自动压缩。`claude-remote-clear-keepalive` 在第二次租约清空会话，第三次租约检查新历史、设备块及保活前缀。`claude-remote-help` 在只执行本地命令后恢复。`claude-remote-fresh` 丢弃镜像记录并保留本地 JSONL，再全新启动。本机恢复、日期、UTC 和远程 SessionStart 钩子场景覆盖原生附件。设置 `CAPTURE_MIDNIGHT=1` 可采集同一进程内的跨日变化，等待时间按选定时区到午夜的剩余时间计算。

在仓库根目录运行 `npm -w worker run capture`，参见[准备和比较步骤](sdk-upgrade.zh.md#采集模型请求)。真实 runner 使用模拟 OAuth 凭据和本机模拟的 Messages API，覆盖本机主会话、只读记忆的 agent、使用模拟设备的远程主会话和本机与远程 keepalive。本机主会话和保活还有带干扰配置的场景，用于检查用户主目录、祖先目录和项目配置是否泄漏。本机与远程子代理场景让主线程启动一个 general-purpose 和一个 Explore 子代理，记录各自的第一个请求。子代理首条用户消息必须包含自己的提示，请求中不能有工具结果。它用 `bypassPermissions` 运行，因为 auto 模式的分类器会拒绝模拟的 Agent 调用。每个保活场景最后两条请求依次为 fork 请求和主进程的下一条请求。前缀检查去掉缓存标记和最后一条用户消息，逐字节比较原始工具、系统块和消息历史。另一次检查排除相同的内容后比较整个请求体。在 2.1.358 上，提示前缀检查通过，完整请求体的会话元数据和 `safeguards` 存在差异，与 2.1.330 相同。

要获取真实计数，将 OAuth 令牌设为环境变量 `CIRCUS_CAPTURE_CLAUDE_TOKEN`，并保留用户的代理变量（包括 `HTTPS_PROXY`）。缺少代理时，当前网络会返回 HTTP 403 `network_edge_blocked`。工具会向真实 API 各发送一次本机主会话和 agent 的首轮请求，将输入、缓存创建、缓存读取和三者之和写入 `*.usage.json`。取消设置令牌变量即可恢复离线采集。

## 速度和推理强度

worker 逐行读取 `supportedModels()`。只有 `supportsFastMode` 为真才提供 Fast，Standard 关闭快速模式。运行时通过 `applyFlagSettings` 切换。两档使用独立的提示缓存。worker 按 init 和 result 上报实际速度，冷却期间为 standard。

`supportsEffort` 为假时没有可选推理强度，否则采用 `supportedEffortLevels`。只有字段缺失才回退到 low、medium、high、xhigh 和 max。
