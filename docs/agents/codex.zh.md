# Codex：circus 笔记

[English](codex.md) | 中文

这里记录我们对 Codex 的了解中，circus 持续支持它需要用到的部分。只收会影响三件事的事实：worker 怎样启动 `codex app-server`、什么内容进入模型的上下文、提示缓存能不能命中。一般性的 Codex 文档不放在这里。Claude Code 的对应笔记是 [claude-code.zh.md](claude-code.zh.md)，升级步骤见 [sdk-upgrade.zh.md](sdk-upgrade.zh.md)。

下文的请求结构和缓存行为都是用 worker 锁定的 [Codex 0.180.0](sdk-upgrades/codex-0.180.0.md) 采集的：由 worker 真实的 `CodexSessionRunner` 和 `CodexProcesses` 启动 Codex，对接一个记录每个请求的模拟 Responses API。较早的大小估计来自 2026-12-12 对 0.172.0 的测量。

## 原则

和 Claude Code 相同（见 [claude-code.zh.md](claude-code.zh.md#原则控制加载环节而不是内容)）：基础指令和工具定义随 Codex 版本变化，circus 可以控制 Codex 从哪些输入加载。继续同一个 thread 的每个 app-server 都必须从相同的输入加载。本机模式和远程模式只差命令是否经 daemon 执行。

## 请求结构

在 0.180.0 的采集中，线程的第一轮以一次流式 `POST /v1/responses` 请求开始，请求头带 `x-openai-internal-codex-responses-lite: true`。请求体没有顶层的 `instructions` 和 `tools`，模型看到的全部内容都按以下顺序放在 `input` 数组里：

1. **developer 消息：工具。** `additional_tools` 条目包含 `functions.exec`、`functions.wait`、`functions.send_message_to_user_async` 和 `clock.sleep`。主会话还多一个 `functions.request_user_input_async`。
2. **developer 消息：基础指令**，由 Codex 提供。
3. **developer 消息：权限和延迟加载的工具。** `<permissions instructions>` 块随当前权限模式变化。`<tools>` 块列出延迟加载的工具命名空间（其中的工具不会预先描述）：`mcp__circus`，主会话还有 `message_user`。
4. **developer 消息：circus 上下文。** 每个 circus 条目单独一条消息，用以条目键命名的标签包住，例如 `<circus_001>` 或 `<circus_memory_001>`。见 [circus 追加的内容](#circus-追加的内容)。
5. **user 消息：项目上下文。** 项目指令（标题为 `# AGENTS.md instructions for <cwd>`）和 `<environment_context>`（工作目录、shell、日期、时区和权限）放在同一条消息里。
6. **user 消息：输入。** 用户消息放在最后。

`functions.exec` 是 Codex 的 Code Mode 工具：模型编写 JavaScript，在 V8 隔离环境中运行。在其中，模型通过 `ALL_TOOLS` 查到可用的嵌套工具（包括延迟加载的工具），再通过 `tools` 调用。主会话用 `tools.message_user__request_user_input(...)` 同步提问。agent 没有任何提问工具，同步和异步的都没有。circus 的 MCP 工具也这样调用，例如 `tools.mcp__circus__agent_create(...)`，所以 circus 提示词里的名字和模型实际调用的一致。

其他字段：`model`、`reasoning.effort`（会话的推理强度，抓包里是 `medium`。未指定时控制面优先使用提供方上报且模型支持的默认档，其次是模型支持的 `medium`，再其次是目录中支持列表的第一档。列表为空时使用 `medium`）、`store: false`、`parallel_tool_calls: false` 和 `prompt_cache_key`。计量信息在 HTTP 头里（`originator: circus`，`x-codex-turn-metadata` 里有沙盒模式、模型和 effort）。请求体的 `client_metadata.originator` 也带有 `circus`。这些字段都不进入提示词。

worker 将[运行时通知](../features/notifications.zh.md)放在用户消息里，每条用一个 `<system-reminder>` 包装。Codex 在 `turn/start` 或 `turn/steer` 里收到与 Claude 相同的后台事件提示语。Codex 没有对应的原生格式。

## 提示缓存

`prompt_cache_key` 等于线程 ID，所以缓存按线程分区，线程切换账号后仍沿用同一个键。首轮的 circus 条目排在项目指令和环境上下文之前，因此改动某个条目也会影响后面这部分上下文的缓存复用。

Codex 按键记住已发送的条目。两个切换场景的抓包都显示，第二次请求的开头逐字节保留了第一次请求。主会话从 Full Access 切到 Ask 时，除了原生权限更新，还会追加一条 circus 审批说明（这次抓包中是 `circus_004`）。从 Ask 切回 Full Access 时，只追加原生权限更新。旧的审批说明仍在历史里，所以开头就写明适用的两个模式。

新的 app-server 恢复线程时，0.172.0 会在恢复后的第一轮把全部 circus 条目再追加一遍。在 0.180.0 的 `codex-main-resume` 采集中，原有前缀保持不变；条目没有变化时，只追加上一轮的回答和新的用户消息。

## circus 追加的内容

worker 在 `worker/src/prompts/` 中统一生成两种 CLI 的提示。每轮 `turn/start` 都通过 `additionalContext` 依次发送 Ledger、附件、身份、审批和记忆。`worker/src/codex/thread.ts` 中的 `codexInstructions` 将文本拆为每条最多 4,000 字节的条目，指令从 `circus_001` 开始编号，记忆从 `circus_memory_001` 开始编号。

每个主会话都收到协作说明和 `team`、`session_send`、`session_read` 工具。编排者还收到 agent 管理说明和 `agent_create`、`agent_send`、`agent_stop`、`agent_shutdown`、`agent_list`、`usage` 工具。Agent 会话没有这两组工具。agent 结束一轮时向主会话汇报，由主会话决定是否转告其他主会话。

Issue 工具和身份段的 issue 说明取决于会话记录的 **Ledger 与 Issue** 开关值。提示词仅在有 Ledger 路径时要求在 Ledger 中记录决策。

只有主会话在 Ask 和 Auto-review 模式下才会收到审批说明。它排在所有指令的最后，Full Access 省去这一条不会影响其他条目的编号。同步提问的工具结果会告诉模型结束这一轮，异步提问则允许模型继续工作。提示词原文见[审批与提问](../features/approvals.zh.md)。

Codex 没有原生记忆。记忆可写时，circus 提供目录、改编自 Claude Code 原生 `# Memory` 段的说明（文件格式和规则相同）、收集器提示和截断后的索引。全文见 [features/memory.zh.md](../features/memory.zh.md#codex-主会话)。

只有记忆可写时才会加入收集器提示。记忆目录不能有子目录，最多存放 200 个 UTF-8 文件，每个文件最多 64 KiB，总计最多 2 MiB。文件名须匹配 `[A-Za-z0-9._-]+\.md`，不超过 255 字节，忽略大小写后不能重名。

对于 agent 和设置了 `snapshotPathsReadOnly` 的会话，两种 CLI 共用同一段只读记忆说明。circus 指明目录，说明如何读取和核实记忆，禁止写入，并附上截断后的 `MEMORY.md` 索引。只读索引为空或没有记忆路径时，省略记忆段。各场景的快照测试见 `worker/test/prompts.test.ts`，快照文件见 `worker/test/prompts/__snapshots__/`。

2026-12-12 在本次改动前实测，主会话中 circus 的条目约占 1.6k 个 token。这一数据有待重新测量。

会改变模型所见内容的启动设置（`worker/src/codex/processes.ts`、`worker/src/codex/thread.ts`）：

- `skills.include_instructions=false` 关闭整个技能目录。
- `agents.enabled=false`、`features.multi_agent=false`、`features.multi_agent_v2=false`：没有 Codex 的子 agent 工具（否则约多 1.6k token），由 circus agent 代替。
- 主会话开启 `features.default_mode_request_user_input`，在计划模式之外也能同步提问。agent 设置 `tools.experimental_request_user_input.enabled=false`，两个提问工具都会移除。模型目录仍会提供 `send_message_to_user_async`，发出的消息只留在 agent 自己的记录中。
- 主会话和 agent 都设置 `features.goals=false`。在 0.172 的 app-server 探针中，对空闲线程调用 `thread/goal/set` 后，客户端还没发 `turn/start` 就收到了 `turn/started`。worker 需要自己发起每一轮，才能跟踪轮次。
- `project_doc_fallback_filenames = ["CLAUDE.md"]`：项目没有 `AGENTS.md` 时读 `CLAUDE.md`，标题仍是 `# AGENTS.md instructions`。`@` 引用不展开。
- `mcp_servers.circus` 设 `default_tools_approval_mode = "approve"`。
- `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` 设定 `originator` 请求头。

## 当前的加载来源

| 输入 | 本机 | 远程 |
|---|---|---|
| `CODEX_HOME` | 由 worker 管理，每个提供方一个，在 worker 数据目录下（`codex/<提供方 id 的 sha256>`） | 提供方的目录加 `remote/<设备 id>`，里面的 `environments.toml` 指向设备，并设 `include_local = false` |
| 环境变量 | worker 的环境，去掉 `OPENAI_*`、`CODEX_*` 和父级 Claude 会话的变量 | 同左 |
| `HOME` | worker 真实的 `HOME` | 同左 |
| 项目指令 | 项目里的 `AGENTS.md`，没有则 `CLAUDE.md`，由 Codex 读取 | 由 Codex 经 exec server 在设备上读取 |

因为 `CODEX_HOME` 不是 `~/.codex`，用户的 `~/.codex/AGENTS.md`、`config.toml` 和 plugins 不会加载。

Codex 仍会扫描 `$HOME/.agents/skills` 等技能目录。关闭目录后，内置技能和用户技能的列表都不会进入模型上下文，命令仍使用 worker 的真实 `HOME`。使用空主目录的 4 个场景都移除了 `<skills_instructions>` 块（在本工作树中为 2,255 字节，包含临时技能根路径）。

和原则不符的已知问题：

- **没覆盖 ChatGPT 登录。** 抓包用的是 API key。ChatGPT 登录下，plugins 和 apps（ChatGPT connectors）可能会加工具或指令；要用真实的 ChatGPT 提供方，经记录请求的代理抓一次。

## 上下文基准

以下是启用技能目录时的历史数据，用 tiktoken `o200k_base` 计数，再乘 1.036（同一请求体，真实的 `codex exec` 请求报的数比 `o200k_base` 多 3.6%；没有 GPT-6 的 tokenizer）：

| 场景 | token |
|---|---|
| 主会话，空 `HOME` | ≈13.0k |
| agent，空 `HOME` | ≈12.1k |
| 主会话，带用户的 `~/.agents/skills` | ≈16.8k |

按来源（主会话，`o200k_base`）：工具 39%，基础指令 40%，skills、权限、协作模式和延迟工具 7%，项目指令和环境 2%，circus 的条目 13%。

## 测量

在仓库根目录运行 `npm -w worker run capture`，参见[准备和比较步骤](sdk-upgrade.zh.md#采集模型请求)。检查本机主会话的 Full Access 和 Ask 两种模式、agent 以及只有 `CLAUDE.md` 的项目，确认请求中都没有 `<skills_instructions>`。

在 worker 的 app-server 命令行后追加 `-c` 覆盖，让它连到假 Responses API：一个带假 base URL、`requires_openai_auth = false` 的 `model_provider`，用 API key 登录。其余部分（`thread/start` 的配置、circus MCP 挂载、`additionalContext`）都来自 worker 的代码。ChatGPT 登录不能这样测：worker 把 ChatGPT token 交给它管理的 `CODEX_HOME`，不能拷入 `auth.json`。

## 速度和推理强度

每次刷新目录时，先调用一次 `configRequirements/read`，再分页读取 `model/list`。在 `requirements.featureRequirements` 中，`fast_mode` 为假时排除 priority，`ultrafast_mode` 为假时排除 ultrafast。除非 `supportsIndependentSpeedModes` 为真，关闭 Fast 也会关闭 Ultra Fast。缺失的限制不生效。忽略 flex 和未知档位。推理强度取自 `supportedReasoningEfforts`。

启动、恢复、更新线程以及开始轮次时，Standard、Fast、Ultra Fast 分别传 `default`、`priority`、`ultrafast`。显式指定 default 可避免继承付费档位。app-server 提供线程设置，无法确认每轮的实际计费。agent 按线程设置和目录能力上报。
