# agent、Codex 主会话与主会话

[English](agent-sessions.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

## agent

`?mock=team` 在当次页面加载中，往 circus 项目里添加一个位于 devbox 上的会话 `Review the worker protocol before v0.3`（`src/api/mock/agent-team.ts`）：一个名为 `brave-otter` 的主会话，它通过 circus MCP 工具运行了几个 agent。它的对话里有一次 `mcp__circus__usage` 调用、每个 agent 各一次 `agent_create` 调用，以及 `agent_send`、`agent_shutdown`、`agent_list` 和 `session_read` 调用，还有它的 agent 在轮次结束时发回的 `agent_stopped` 备注，每条备注都会开始一轮并得到简短回复：完成、出错和启动失败。它的 agent 列在标题栏的 agent 计数背后（计数只算未关闭的）：

| agent | 状态 | 租约 | 速度 |
| --- | --- | --- | --- |
| `opus-12-review` | 正在运行第二轮（第一轮因 API 过载失败；主会话让它继续） | Claude Max | Fast，实际也以 Fast 运行 |
| `docs-sweep` | 两轮后空闲，第二轮是主会话发来的追加任务 | | |
| `e2e-flaky` | 以 `quota_exhausted`（Fable 5.2）排队，在页面加载 2 小时 13 分钟后解除，届时 Claude Max 的 Fable 5.2 窗口（被同一个 preset 用完）重置 | | |
| `bench-libvips` | 目录不存在导致一次 `start_failed` 通知后，以 `model_unavailable` 排队 | | |
| `spike-quic` | 一轮后被关闭（只读，原因 `shutdown`） | | Fast，实际以 Standard 运行（`extra_usage_disabled`） |
| `thumb-cache` | Codex：一轮后空闲，那一轮包含所有 Codex 条目类型（见下文） | （加 `?mock=codexlease` 时为 ChatGPT Pro） | Fast，实际也以 Fast 运行 |
| `codex-migrate` | Codex：一轮后只读，因为它的 worker 丢失了 Codex 线程（`AgentInfo.codex_thread_lost`，原因 `codex_thread_lost`） | | Ultra Fast，实际也以 Ultra Fast 运行 |

agent 没有自己的提供方：列表里写的是 agent 当前租约所用的提供方，没有租约时不写。

以非 standard 速度创建的四个 agent（`agent_create` 调用中的 `speed`，即 `SessionConfig.speed`）带有其 CLI 报告的实际速度（`AgentInfo.speed`），列表行在模型旁标出所请求的速度（实际运行得更慢时加删除线）；`agent_list` 调用的结果里也有。`spike-quic` 的这一轮以 standard 速度运行，所以它的 `agent_stopped` 备注里有一行 `<speed>standard (extra_usage_disabled)</speed>`。在 agent 的对话框里停止它的轮次时，如果它最后一次报告的速度与请求的不同，发出的备注里同样有这一行。

`keen-lark`（[主会话](#主会话)）下的 agent 涵盖了这里没有展示的状态。

这些 agent 收到的消息都来自 `brave-otter`（带 `sender`、没有客户端消息 id 的 `KIND_INPUT_ACCEPTED`）。服务器对 agent 会拒绝的请求，mock 也拒绝：用户给它发消息（`failed_precondition`）、归档它（`invalid_argument`）以及它的保活（`failed_precondition`）；`ListSessions` 只有带 `parent_session_id`（必须是主会话的 id，否则 `not_found`）时才列出 agent，并且每个都带配置，这一点和其他列表不同；删除主会话会一并删除它的 agent（删除对话框会给出 agent 数量，并说明运行中的 agent 会被中断）。停止 agent 的轮次（点它对话框里的“停止这一轮”）会给它的主会话发一条状态为 `stopped` 的 `agent_stopped` 备注，主会话随之开始一轮并给出简短回复，和 agent 正常完成一轮时一样。agent 的调度方式和主会话相同（排队原因也相同），运行在支持其 agent 类型的 worker 上，并以该 worker 的提供方持有租约。`e2e-flaky` 的 `quota_exhausted` 会一直保持，因为 mock 不判断用量。

### Codex agent

`thumb-cache`、`codex-migrate` 和 keen-lark 的 `thumb-resize` 运行的是 Codex（`src/api/mock/codex-team.ts`）：它们的列表行以 Codex 的图标开头，模型名称取自提供方的模型目录，对话框用 Codex 渲染器绘制事件（`src/components/session/codex-item.tsx`）。它们的轮次按 Codex worker 的方式记录：主会话的输入（`KIND_INPUT_ACCEPTED`）、携带 app-server 的 item/completed 对象的 `KIND_CODEX_ITEM` 事件，以及 circus 自己的 `KIND_RESULT` JSON（`result`、`is_error`、`errors`、`duration_ms`、`usage`）。`thumb-cache` 的这一轮包含：推理摘要、评述、计划、一条搜索命令、一次网页搜索、一次 MCP 调用和一次失败的 MCP 调用、一次同时更新、新增和删除文件的文件改动、一次输出很长且失败的测试运行（退出码 1）、一个 Codex 会重试的错误（带 `willRetry` 的 `KIND_CODEX_ERROR`，显示为一行不显眼的提示）、一次修复、再次运行并通过、一次上下文压缩、一个 Web 没有对应卡片的 `imageView` 条目（一张收起的卡片，内含它的 JSON），以及最终回答，它的 `agent_stopped` 备注也带着这个回答。`codex-migrate` 的对话框会说明它为什么只读。`thumb-resize` 的这一轮包含较少见的条目：一条被审批策略拒绝的命令、打开页面、在页面内查找以及不带查询词的网页搜索、一次应用失败的文件改动、一次移动文件的改动和一次没有 diff 的改动、一次不带消息的重试，以及一个 Codex 不会重试、导致本轮失败的错误（它的 RESULT 带 `is_error`，错误放在 `errors` 中）。mock 不流式发送 Codex 的 delta：它的 agent 不运行实时轮次，所以不会显示命令的流式输出，也不会显示因中断或条目过大而结束的条目。在开发者模式下，每个 Codex 轮次末尾有一行用量信息（会话的模型、缓存命中率、读取的 token 数和未命中缓存的 token 数，以及本轮耗时，均取自它的 RESULT）。`brave-otter` 用 `session_read` 读取 `thumb-cache` 的这一轮，结果是控制面为 Codex 轮次渲染出的文本（`[reasoning]`、`[tool]`、`[tool result]` 等行和 `[completed]`）。

## Codex 主会话

新会话的模型选择器先列出 Claude Code 的模型，再列出 Codex 的模型（devbox 上 ChatGPT Pro 的模型目录），各自归在所属类型下；所选模型决定会话的类型，mock 和服务器一样由模型推导类型（没有任何提供方提供的模型按 Claude Code 运行，并进入等待）。选中 Codex 模型时显示 Codex 的三种权限模式（完全访问（默认）、需要批准、替我批准），就像选中 Claude 模型时显示 Claude Code 的模式一样；模型面板显示该模型支持的推理强度和速度（GPT-6.2 Astra 除了 Fast 还有 Ultra Fast；mini 两者都没有）；mock 拒绝另一类型的权限模式、另一类型的推理强度，以及模型不支持的速度。Codex 主会话的输入框只列出 Codex 模型，以及各模型在目录中的推理强度，并且和 Claude Code 主会话一样立即修改模式和速度（参见[会话](sessions.zh.md#会话)）；它的上下文卡片没有压缩点，也没有保活，打开保活会被拒绝。它的轮次按 Codex worker 的方式记录（`src/api/mock/codex-main.ts`）：没有 SDK 消息，只有 Codex 的条目、它的上下文报告（272,000 token，没有压缩点）和 circus 的 RESULT。消息中的魔法词：

- `danger`：一条有风险的命令，如何处理取决于会话的模式：直接运行（完全访问）、交给用户（需要批准）或交给审查者（替我批准，结果为批准）；
- `approval command`、`approval files`、`approval permissions`：不论什么模式，都发起对应类型的审批，就像 worker 为它拒绝过的请求发起审批那样（命令会先显示被拒绝的条目，文件改动会先显示请求；权限则都不显示）；批准后允许重试运行一次；
- `review approved`、`review denied`、`review timeout`、`review aborted`、`review network`：一次自动审查，先以备注的形式进行片刻，然后在条目的卡片上给出结论（网络审查不针对任何条目，所以一直是备注）；
- `question`：Codex 的两个问题（一个带“其他”选项，一个不带）；`question text`：一个没有选项、只能用文字回答的问题；
- `async question`：Codex 的异步问题（request_user_input_async，一个带建议答案，一个不带），在轮次进行中提出，和 worker 为那条不写入 transcript 的 agentMessage 注册问题的方式一样；它们不会顶替其他问题，其他问题也不会顶替它们，所以可以同时有好几个在等待，各自单独回答或关闭；在轮次进行中给出的回答会送达这一轮（回复会说明这一点），轮次结束后给出的回答会开始下一轮；`async question text`：只提出不带建议答案的那个；
- `circus tools`：调用 circus 自己的工具（usage、agent_create、agent_send、agent_list、team、session_send、issue_create，以及一次失败的 attachment_read），显示在 Claude Code 会话里对应的卡片上；
- `file cards`：两次文件修改，路径都是 mock 设备上有的文件（[文件](files.zh.md)）：一次修改 `src/server/handler.go`（相对路径）和 `README.md`（绝对路径），一次把 `notes.txt` 移到 `docs/architecture.md`；每个路径都会在标签页中打开这个文件；
- `usage limit`：Codex 以一个不重试的错误结束这一轮，它的 `codexErrorInfo` 是 `usageLimitExceeded`，失败行用 UI 自己的话说明原因；
- `retry error`：Codex 遇到一个会重试的错误（流断开），然后回复；
- `worker lost`：回复的开头以流式传来（`KIND_CODEX_DELTA`），随后 worker 丢失：这一轮像控制面记录的那样以中断结束，已传来的文字留下，标为未保存；下一轮的租约先送达一条 `previous_turn_interrupted` 备注，和 Codex worker 发布的一样。

`?mock=codexmain` 往 circus 项目里添加四个位于 devbox 上的 Codex 主会话（`src/api/mock/codex-main-demo.ts`）：`swift-kestrel`（`codex-ask`，需要批准，Fast）包含一条已批准的命令和一项已批准的权限、一个条目始终没到达的已拒绝文件改动、一条被更新的请求挤掉的命令（它们都仍以审批卡片的形式留着），以及每种类型各一个待处理的审批（一条命令、一个带 diff 的文件改动、一项权限）；`amber-finch`（`codex-review`，替我批准）包含审查者对命令的结论（批准、以高风险和严重风险拒绝、超时、已停止）、一次网络审查，以及几次没有对应卡片的审查（文件改动、MCP 工具、权限、未知类型的操作、来自更新版本 Codex 的状态），后者以备注显示；`bold-marten`（`codex-chat`，完全访问）包含 circus 的工具卡片、一个已回答的提问，以及一个待回答的提问，其中有一个没有选项的问题；`keen-osprey`（`codex-async`，完全访问）包含 Codex 的异步问题：一对在轮次进行中已回答，另有两个同时在等待，一个来自已结束的轮次，一个来自仍在进行的轮次。只有异步问题在等待时，会话显示为运行中（侧栏里也是）；点停止会结束这一轮，之后会话需要一个回答，回答后开始下一轮。

## 主会话

`?mock=team` 还添加 `quiet-heron`，circus 项目在 devbox 上的第二个主会话（`Make the end-to-end suite stable…`），以及 `old-lynx`，一个已归档的主会话（四天前归档，有一轮已完成），用户都是 `Eric`。两者通过 circus MCP 工具交流：`team`（返回 Markdown，每个主会话一个 `### NAME` 块，调用者排在最前并标注“(you)”）和 `session_send`；每条消息以 `peer_message` 备注的形式到达（`<peer-notification>`，带发送方的名称和用户），视图把它显示为卡片。卡片里的名称链接到对应的会话，已归档的也不例外：

1. `quiet-heron` 查询团队，它用 `session_send` 发给 `old-lynx` 的消息被拒绝（错误为 `No message was sent. old-lynx is archived.`）。
2. 用户让 `brave-otter` 把那些不稳定的测试交出去（用户的消息会把它的对等轮次计数清零）：它查询包含已归档会话的团队（于是多了 `old-lynx`），把 #4 交接出去（带 `issue` 和 `owner` 的 `issue_update`），并用 `session_send` 告知 `quiet-heron`，后者随之开始下一轮。
3. 在这一轮里，`quiet-heron` 给 `brave-otter` 发了四条消息。前三条各让 `brave-otter` 开始一轮（中间没有用户消息），给出简短回答；第四条因达到对等轮次上限而被暂扣。
4. 用户发给 `brave-otter` 的下一条消息把暂扣的消息一并带上：用户消息和这条备注在同一轮里。排在它们前面的，是两次同步留下的暂扣备注 `memory_synced` 和 `ledger_synced`，这两次同步把 `quiet-heron` 的记忆文件和决策带进了 `brave-otter` 的快照（`[circus memory]` 和 `[circus ledger]` 消息，各自列出改了什么、由哪个会话改的），视图用各自的标签显示它们，和合入备注类似。第 3 步中 `quiet-heron` 的那一轮以一条关于其记忆的 `ledger_merged` 备注（`[circus memory]`）开始，视图把它标为记忆合入。

工具结果与 worker 的文本完全一致（`worker/src/agent-tools.ts` 中的 `renderTeam`、`renderPeerSent` 和 `agentErrorText`）。`session_send` 卡片从这些文本中读出结果（会并入正在进行的轮次、会开始新的一轮、被暂扣及原因、已接受、被拒绝，或者投递情况未知：等待先结束了、调用被截断，或所在轮次结束时还没有结果），`team` 卡片渲染其中的 Markdown，每个标题都带链接；参见 `src/lib/peer-sessions.ts`。消息和 team 结果中的原始 HTML 按纯文本显示。

`?mock=team` 还添加 `keen-lark`（`Start the remaining checks…`，`src/api/mock/team-edges.ts`），第三个主会话，它的 agent 涵盖了 `brave-otter` 的 agent 没有展示的状态：

| agent | 状态 | 租约 | 速度 |
| --- | --- | --- | --- |
| `migration-review` | 已损坏：它这一轮的 transcript 没能保存 | | Fast，实际以 Standard 运行（`rate_limit`） |
| `log-scan` | 历史已满而只读（原因 `transcript_full`；对话框里会说明） | | Fast，实际以 Standard 运行，没有原因 |
| `profile-cpu` | 两轮后空闲 | | Fast，实际以 Standard 运行（`cooldown`，fast 模式已暂停） |
| `profile-io` | 正在运行第二轮（第一轮随它的 worker 一起丢失） | Claude Max | Fast，尚未报告实际速度 |
| `thumb-resize` | Codex：一次失败的轮次后空闲（[Codex agent](#codex-agent)） | | |

它们的 `agent_stopped` 备注分三个通知轮次送达，每轮几条：带速度行 `standard (rate_limit)` 和 `standard` 的错误、状态 `interrupted`，以及控制面不会写出的状态和速度（`paused`、`throttled (burst_limit)`、`throttled`），视图把它们视为未知状态，并照原样显示名称。接着，它用 `brave-otter` 没用过的形式调用 agent 工具和会话工具来整理团队：失败的调用（名称已被占用的和不带名称的 `agent_create`、`agent_send`、`agent_stop`、`agent_shutdown`、带轮次编号的 `session_read`、`agent_list`、`usage`、`team`；worker 会写错误文本的，用 worker 的文本，其余用编造的控制面拒绝信息）、一次带中断的 `agent_send`、一次 `agent_stop`、读取第 2 轮的 `session_read`、一次指定了已删除提供方的 `agent_create`（以提供方 id 显示），以及发给 `quiet-heron` 的 `session_send`，每种结果各一次：并入正在进行的轮次、已接受、因有更早的输入而暂扣、因目标的状态而暂扣、无原因暂扣，以及投递情况未知（worker 的“The connection closed before a reply arrived…”错误）。它的最后一轮仍在进行：一次 `agent_create` 和一次 `session_send` 在等待结果。
