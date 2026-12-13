# Claude Code：circus 笔记

[English](claude-code.md) | 中文

这里记录我们对 Claude Code 的了解中，circus 持续支持它需要用到的部分。只收会影响三件事的事实：worker 怎样启动 CLI、什么内容进入模型的上下文、提示缓存能不能命中。一般性的 Claude Code 文档不放在这里。Codex 的对应笔记是 [codex.zh.md](codex.zh.md)。

除非另有说明，下面的事实都是 2026-12-12 测得的：Claude Code 2.1.330（Agent SDK 0.3.330），由 worker 真实的 `SessionRunner` 启动，对着一个记录每个请求的假 Messages API。

## 原则：控制加载环节，而不是内容

CLI 发出的大部分内容 circus 控制不了。系统提示、内置工具和它们的描述、skills 列表和各种 reminders，每个 Claude Code 版本都会变，不同凭据类型下也不一样（见下文"API key 和 OAuth"）。锁定版本和 [sdk-upgrade.md](sdk-upgrade.md) 里的升级检查能让这些变化被看见，但阻止不了。

circus 能控制的是 CLI 从哪些输入加载：环境变量、`HOME` 和 `CLAUDE_CONFIG_DIR`、setting sources、MCP 配置、hooks、工作目录及其上级目录，以及 circus 自己追加的系统提示。只有两个请求的前缀逐字节相同时，提示缓存才会命中，保活才有意义。所以规则是：**延续同一段对话的每个 CLI 进程，都必须从相同的输入加载**。这包括主 CLI 跨重启和跨租约、本机模式和远程模式（两者只差工具走不走 daemon），以及保活 fork。来自用户机器的东西（真实的 `~/.claude`、`~/.claude.json`、项目上级目录里的 CLAUDE.md）都是 circus 控制不了的输入，不应加载。

## 请求结构

会话的第一个请求是一个 `POST /v1/messages?beta=true`（流式）。在它之前不发任何辅助请求（比如生成标题）。按顺序：

- **`tools`**：直接加载的工具（主会话 13 个：Agent、AskUserQuestion、Bash、Edit、Read、Write、ListAgents、ReportFindings、ScheduleWakeup、Skill、ToolSearch、Workflow，以及一个 `defer_loading` 占位）。其余工具，包括 circus 的 MCP 工具，都是延迟加载：上下文里只有名字，模型通过 ToolSearch 加载定义。工具定义约占第一个请求的 58%。
- **`system`**：三个文本块。
  1. 计费头 `x-anthropic-billing-header: cc_version=…; cc_entrypoint=sdk-ts;`，不带 `cache_control`。
  2. SDK 的身份行。
  3. 主提示，后面接 circus 的追加内容（见下文）。
- **`messages[0]`**（user）：几个 `<system-reminder>` 块，分别是项目指令（展开了 `@` 引用的 CLAUDE.md，以及 auto memory 的 `MEMORY.md`）、git 状态和署名规则，最后是用户原样的第一个 prompt。
- **`messages[1]`**（role `system`，一条会话中系统消息）：环境（cwd、平台、模型）、延迟工具名、子 agent 类型、skills 列表（约 2.3k tokens）、权限模式说明和日期。

body 里受 circus 影响的其他字段：`model`、`output_config.effort`（circus 没设 effort 时为 `medium`），以及 `safeguards`。`safeguards` 里有权限模式、cwd、`HOME` 和 allow、deny 规则（circus 的 `allowedTools` 在这里以来源 `cliArg` 出现）。

## 提示缓存

CLI 用 `cache_control: {"type": "ephemeral"}` 在 `system[1]`、`system[2]` 和 `messages[1].content[0]` 上设缓存断点。一个断点缓存从开头到它所在块（含）的前缀，顺序是 `tools`、`system`、`messages`。`ephemeral` 是唯一的类型，缓存在 TTL 内没被再次读取就会过期。

- 用 OAuth token 时，断点带 `ttl: "1h"`（以及 `extended-cache-ttl-2025-04-11` beta）。用 API key 时没有 `ttl`，即 5 分钟。保活间隔要按实际发出的 TTL 来定。
- `tools` 排在最前，所以直接加载的工具只要有差异（比如某个 MCP 服务器的工具没被延迟加载），整段缓存都不命中。延迟工具名、skills 或环境有差异，从 `messages[1]` 起不命中。
- circus 的追加内容在 `system[2]` 里，在一个 CLI 进程的生命期内不变；改了它，`system[1]` 之后全部不命中。

CLI 的主提示里有一句："The system may send updates, reminders, or modifications to rules via mid-conversation system turns."。这种消息是 `messages` 里的一条 `role: "system"` 消息，不是顶层 `system` 字段。API 只接受它跟在 user 消息后面，并且是最后一条消息或后面紧跟 assistant 回复。所以它总是追加在对话当前的末尾，前面的字节一个都不变：缓存照样命中，从下一个请求起这条新消息也成为前缀的一部分。第一个请求的 `messages[1]` 就是这样一条消息。keepalive 采集检查了同一会话在配置不变时的两轮请求，未覆盖新加载的延迟工具和环境更新。

对 circus 来说，这意味着：会话中途想改变给模型的指令（比如切换权限模式后的审批说明），都必须作为新消息追加，就像 Codex 收 `additionalContext` 那样；绝不能去改 `system[2]`，那样从 `system[2]` 起缓存全部失效。

## circus 追加的内容

worker 在 `worker/src/prompts/` 中统一生成两种 CLI 的提示。Claude Code 在 `claude_code` 预设后依次追加 Ledger、Library、远程设备说明、身份和记忆，各段用空行分隔，跳过缺失的段落。

记忆可写时，worker 设置 `autoMemoryEnabled: true` 和 `autoMemoryDirectory`，由 Claude Code 加载原生自动记忆。circus 只在末尾追加收集器提示。记忆只读或没有目录时，worker 关闭原生自动记忆，不设置目录。

只要 Claude 会话 ID、记忆路径和只读标志相同，worker 就会在 CLI 重启和跨租约恢复时复用保存的只读索引。若 worker 没有保存的启动前缀，主进程启动时会从本地或设备读取当前索引。

有匹配的启动前缀时，保活分叉会逐字节复现 circus 追加的提示。记忆路径或只读标志变化时，worker 跳过分叉并报告 `PREFIX_CHANGED`。没有保存的前缀时，本地保活分叉会重新生成追加的提示，记忆只读时会重读索引。远程保活则跳过分叉并报告 `FAILED`。

只有记忆可写时才会加入收集器提示。记忆目录不能有子目录，最多存放 200 个 UTF-8 文件，每个文件最多 64 KiB，总计最多 2 MiB。文件名须匹配 `[A-Za-z0-9._-]+\.md`，不超过 255 字节，忽略大小写后不能重名。

对于 agent 和设置了 `snapshotPathsReadOnly` 的会话，两种 CLI 共用同一段只读记忆说明。circus 指明目录，说明如何读取和核实记忆，禁止写入，并附上截断后的 `MEMORY.md` 索引。只读索引为空或没有记忆路径时，省略记忆段。各场景的快照测试见 `worker/test/prompts.test.ts`，快照文件见 `worker/test/prompts/__snapshots__/`。

2026-12-12 在本次改动前实测，主会话中 circus 追加的提示约占 1.8k 个 token，计入 CLI 的 Memory 段和 circus 工具名后约占 2.8k 个 token。这些数据有待重新测量。

## 当前的加载来源

| 输入 | 本机主 CLI | 远程主 CLI | 保活 fork |
|---|---|---|---|
| `settingSources` | `user`、`project`、`local` | 无 | 同主 CLI |
| `strictMcpConfig` | 关：`~/.claude.json` 和项目 `.mcp.json` 的服务器会加载 | 开 | 开 |
| Hooks | 运行 | 运行 | `disableAllHooks: true` |
| 工具列表 | CLI preset | 预设探测得到的固定列表 | 同主 CLI |
| 工作目录 | 项目目录 | 私有目录（`makeCliDirectory`） | 同主 CLI |
| `HOME`、`CLAUDE_CONFIG_DIR` | worker 真实的 `HOME`，不设 `CLAUDE_CONFIG_DIR` | worker 真实的 `HOME`，不设 `CLAUDE_CONFIG_DIR` | 同主 CLI |

和上面的原则不符的已知问题：

- **本机模式会加载用户环境。** 有 `user` setting source 又用真实 `HOME`，用户的 `~/.claude/CLAUDE.md`、skills、plugins、settings 和 MCP 服务器都会进入上下文（实测一份用户配置多了约 1k tokens）。CLI 还会从工作目录逐级向上，加载每一级的 `CLAUDE.md` 和 `.claude/CLAUDE.md`；所以 `/home/<user>/…` 下的项目即使 `HOME` 已隔离，也会把 `/home/<user>/.claude/CLAUDE.md` 当作"项目指令"读进来。
- **本机保活 fork 加载的东西和主 CLI 不同。** 它另加了 `strictMcpConfig` 和 `disableAllHooks`（`worker/src/runner/keepalive.ts`）。主 CLI 有用户或项目的 MCP 服务器，或者某个 SessionStart hook 注入了文字时，fork 的前缀就不同，保活写入的缓存没有人读。fork 启动时还会重新读 CLAUDE.md、skills、plugins 和 settings，主 CLI 启动后这些文件改过的话，效果一样。
- **没有显式禁用 claude.ai connectors。** worker 既没设 `ENABLE_CLAUDEAI_MCP_SERVERS=false`，也没设 `disableClaudeAiConnectors`。提供方用的是长期 OAuth token（`CLAUDE_CODE_OAUTH_TOKEN`），它不会加载 connectors，所以只有将来某个提供方改用 claude.ai 登录凭据时才有影响。

## 上下文基准

第一个请求占用的上下文（input 加 cache creation 加 cache read，真实 API，OAuth，2.1.330）：

| 场景 | Tokens |
|---|---|
| 主会话，空 `HOME` | 19,355 |
| agent，空 `HOME` | 16,659 |
| 主会话，带用户的 `~/.claude` 配置 | 20,408 |

worker 的 `KIND_CONTEXT` 事件里的 `used_tokens` 和这些数字一致。agent 少约 2.7k tokens，主要因为没有 AskUserQuestion 工具（约 1.5k），以及 Ledger、Library 和身份提示更短。同一个 body，`count_tokens` 接口的结果比真实请求多约 2.2k，只能用来比较相对大小。

## API key 和 OAuth

同样的启动方式，凭据不同，发出的请求也不同：

- OAuth 多 `oauth-2025-04-20` 和 `extended-cache-ttl-2025-04-11` 两个 beta，缓存断点带 1 小时 TTL。
- OAuth 多 RemoteTrigger 这个延迟工具和 `schedule` skill。
- ScheduleWakeup 的描述，API key 时按 5 分钟缓存写，OAuth 时按 1 小时缓存写。

检查升级时，要拿同一种凭据类型的抓包来比。

## 测量

在仓库根目录运行 `npm -w worker run capture`，参见[准备和比较步骤](sdk-upgrade.zh.md#采集模型请求)。真实 runner 使用模拟 OAuth 凭据和本机模拟的 Messages API，覆盖本机主会话、只读记忆的 agent、使用模拟设备的远程主会话和本机 keepalive。最后一个场景依次保存首轮请求、fork 请求和主进程第二轮请求。前缀检查去掉缓存标记和最后一条用户消息，逐字节比较原始工具、系统块和消息历史。另一次检查排除相同的内容后比较整个请求体。在 2.1.330 上，提示前缀检查通过，完整请求体的会话元数据和 `safeguards` 有差异。

要获取真实计数，将 OAuth 令牌设为环境变量 `CIRCUS_CAPTURE_CLAUDE_TOKEN`，并保留用户的代理变量（包括 `HTTPS_PROXY`）。缺少代理时，当前网络会返回 HTTP 403 `network_edge_blocked`。工具会向真实 API 各发送一次本机主会话和 agent 的首轮请求，将输入、缓存创建、缓存读取和三者之和写入 `*.usage.json`。取消设置令牌变量即可恢复离线采集。
