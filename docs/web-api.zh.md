# Web API

[English](web-api.md) | 中文

## 用户侧 API

用户侧 Connect API 认证浏览器会话 cookie，使用与 ProjectService 相同的 Origin 规则。用于 CLI 的 Bearer 凭据稍后再说。AuthService.UpdateSettings 要求浏览器会话，并更新该用户上提供的字段。它接受可选的 `developer_mode`、`auto_archive_days`、`display_name` 和外观设置（`theme`、`language`、`code_font_family`、`code_font_size`、`ui_size`、`content_size`），并返回更新后的 User。空请求、超出 0、7、14、30 和 90 的天数值、未指定的枚举值、超出 10 到 24 的代码字号，或者未去掉首尾空白、含控制字符、超过 128 个码点的代码字体名，都返回 INVALID_ARGUMENT。零禁用自动归档。新用户和现有用户默认 14 天，主题和语言跟随系统，代码字体为默认字体、14 px，界面字号和内容字号为中。

**草稿会话**是发送第一条消息前用来承载终端、会话文件和附件的主会话。服务器用 `Session.draft` 标记草稿。每名用户在每个项目里最多有一个草稿。草稿有自动生成的名称，占用一个会话名额。它始终已读且空闲，没有 worker 租约、Ledger 快照或记忆快照，响应里也没有 `Session.ledger`。

- `GetDraftSession(project_id)` 返回调用者的草稿及其配置。项目没有草稿时，响应省略 `session`。
- `CreateDraftSession` 要求提供 `project_id` 和 `model`。模型决定草稿暂用的 agent 种类。省略 `location_index` 时使用项目的 `last_used_location`。并发请求返回同一个草稿。`existing` 为真时，已有草稿保留原来的模型和位置。
- 对普通会话调用 `MoveDraftSession(session_id, location_index)` 会返回 FAILED_PRECONDITION。必须提供位置索引。省略时，服务器在关闭任何终端前就会对 `location_index` 返回 INVALID_ARGUMENT。零表示第一个位置。选择当前位置时什么也不变。换位置时，控制面先从登记表中移除终端，并通知 daemon 停止它们，随后更改设备、启动目录和本机模式，无需等待进程退出。写入失败时草稿仍在原位置，已经关闭的终端不会恢复。

创建草稿或把它移到默认位置时，服务器会准备该位置的工作区。设备可以离线，但必须仍属于调用者。这两个操作都不会改变 `last_used_location`。用草稿 ID 调用 `WatchSession` 可以跟踪工作区准备进度。它会推送与普通会话相同的 `KIND_WORKSPACE` 事件。草稿转为普通会话后，持久事件仍保留在会话视图里。这些事件不会启动 worker，也不会把草稿标为未读。

每次实际移动都会记录一条持久的 `KIND_WORKSPACE` 事件。移到默认位置时，事件报告目标工作区的当前状态，即使工作区已存在。移到显式路径时，事件载荷为 `{"state":"none"}`，`GetSession` 省略 `workspace`。客户端收到这条事件后应清除原工作区状态。每个工作区独立维护版本时间，因此跨位置时应按事件序号确定先后。

发送第一条消息时，先带上 `draft_session_id` 调用 `CreateSession`，再调用 `SendMessage`。指定的草稿不存在或不属于调用者的这个项目时，服务器返回 NOT_FOUND。所选位置必须与草稿的设备和目录一致，否则服务器在 `location_index` 字段上返回 FAILED_PRECONDITION。要换位置，先移动草稿。

服务器执行创建会话的常规检查，跳过会话数量上限检查。它在原记录上应用请求中的配置、指定的 worker 和编排者设置，清除 `draft`，把创建时间和最后活动时间设为当前时间，并按常规准备快照。会话保留原来的 ID、名称、工作区、终端和附件。使用相同的 `client_request_id` 和匹配的设置重试会返回这个会话。即使随后发送消息失败，会话仍然可见。

`GetSession` 和 `DeleteSession` 都接受草稿 ID。关闭草稿时可以给 `DeleteSession` 设置 `draft_only`。服务器在标记删除的事务里检查草稿标记。如果另一个标签页已经把草稿转为普通会话，调用会返回 FAILED_PRECONDITION，并保留该会话。删除项目也会删除草稿。

普通和已归档会话列表、Library 的会话存储列表和团队列表都不显示草稿。发送同伴消息、读取会话或指派 issue 负责人时，按名称找不到草稿。对草稿调用 `SendMessage`、`UpdateSession`、`SetSessionsArchived` 或 `SetSessionsRead` 会返回 FAILED_PRECONDITION。批量操作中含有草稿时，整批失败。

CreateSession 要求调用者的一个项目以及用户存储的模型报告中的一个模型。省略的 `location_index` 使用项目的 `last_used_location`。控制面从该位置填充 `config.device` 和 `config.cwd`，并要求请求中这两个字段为空。它决定 `config.local`，如果请求将其设为 true 则对该字段返回 INVALID_ARGUMENT。模型决定会话的 kind。提供的 `config.agent` 必须与其匹配。

`CreateSession.orchestrator` 为主会话启用 agent 管理工具和提示。服务器通过 `Session.orchestrator` 返回该值。`CreateSession` 成功后，设备、本机模式、agent 种类和编排者标记就固定下来，草稿转为普通会话时也是如此。所有普通主会话都可使用 `team`、`session_send` 和 `session_read`。Agent 会话始终返回 `orchestrator=false`。

未 pin 的会话使用共享的[本机模式](wire/sessions.zh.md#本机模式)放置规则。Claude Code 接受显式的 `pinned_worker_id`，并在 worker 与会话设备同机时选择本机模式。Codex 拒绝非空的 worker pin。空权限模式为 Claude Code 选择 `auto`，为 Codex 选择 `full-access`。两种主会话都接受 `config.speed`，默认为 `standard`。额外档位包括 `fast` 和 Codex 的 `ultrafast`。速度和推理强度必须同时符合某个可用 worker 对该模型上报的 `supported_speeds` 和 `supported_efforts`。

修改 `permission_mode` 或 `speed` 时立即调用 `UpdateSession`。Agent 会话对任一字段返回 INVALID_ARGUMENT。SendMessage 可同时携带模型、推理强度和速度。三者都省略时保留当前设置。切换到不支持当前速度的模型时回到 Standard。只指定模型或显式传入空 effort 时，使用与创建会话相同的起始档位。Codex 优先使用模型支持的默认档。两种模型随后都优先使用支持的 `medium`，否则取支持列表中的第一档。列表为空时请省略 effort，服务端内部使用 `medium`。SessionConfig 返回用户选择和可选的 `effective_permission_mode`、`effective_speed`。生效值缺失时显示选择值。收到临时事件 `KIND_SETTINGS`（`{}`）时刷新。CLI 改写选择或目录不再支持原设置时，持久事件 `KIND_SETTING_CHANGED` 记录 `setting`、`chosen`、`effective` 和可选的 `reason`。

`CreateSession` 会确定本机模式和显式指定的 worker，草稿转为普通会话时也是如此。带 config 的响应报告 `config.local`。`Session.pinned_worker_id` 对已 pin 的 Claude Code 会话包含显式 worker ID，对任一 kind 的未 pin 会话为空。

授权：会话属于拥有其项目的 Web 用户。每次调用都在其所授权写入的事务中，通过调用者的一个项目解析会话（对于 ResolveApproval，是审批的会话），其他情况返回 NOT_FOUND，包括其他用户项目的会话。带 project_id 的 ListSessions 首先要求调用者的该项目（否则 NOT_FOUND）；没有它时，存储列出调用者拥有的每个项目的会话。存储错误映射为固定消息：NOT_FOUND；只读会话、未合并的 Ledger 变更或无效恢复为 FAILED_PRECONDITION；会话、输入和流上限为 RESOURCE_EXHAUSTED；以不同数据复用 client_msg_id 或 client_request_id 为 ALREADY_EXISTS；存储忙碌为 UNAVAILABLE；请求结束为 CANCELED 或 DEADLINE_EXCEEDED；否则为 INTERNAL。参数错误是 INVALID_ARGUMENT，并带一个 `google.rpc.BadRequest` 字段违规，指明请求字段。

新会话要求调用者一个未吊销设备上的项目位置。缺少位置或设备不可用返回 FAILED_PRECONDITION 并带 `location_index` 字段违规。超出范围的 location_index 是 INVALID_ARGUMENT。服务器填充 `config.device` 和启动目录 `config.cwd`。默认位置在会话创建事务中确保其工作区。在 READY 之前，cwd 是占位符 `~/circus/projects/<project_id>`，调度器挂起会话。READY 在创建时提供其绝对 cwd。`Session.workspace` 在默认位置会话的创建、获取、列表和更新响应中填充。`Project.Location.workspace` 对具有工作区行的默认位置填充。显式的 `pinned_worker_id` 必须指名调用者的一个 worker。该位置在同一事务中成为项目的 last_used_location，但不移动项目的 updated_at。

CreateSession 要求一个 1 到 128 字节的 client_request_id，在项目内唯一。使用相同键的重试返回当前会话，不再检查设备或会话上限，也不更改 last_used_location。显式的 location_index 必须与第一次请求解析出的索引匹配。项目的 locations 重新排序后，显式重试必须发送原始索引。省略的索引会复用该结果，即使 last_used_location 已改变。`config.model`、`config.effort`、`config.permission_mode`、`config.speed` 和 `orchestrator` 必须与它们的创建值匹配。重试时省略 effort 会沿用创建时解析出的档位。提供的 `config.agent` 必须与存储的 kind 匹配。请求的 `pinned_worker_id` 也必须匹配。对于请求的 pin，省略和空字符串是等价的。空模式对 Claude Code 等于 `auto`，对 Codex 等于 `full-access`。匹配的重试返回当前会话及其原始放置，即使 worker 或模型目录已改变。不同的设置返回 ALREADY_EXISTS 并带 `client_request_id` 字段违规。使用相同键的并发请求最多创建一个会话。删除会话会释放该键以供新的创建。

控制面在变更事务中自行记录这些持久视图事件，负载为 JSON：

| RPC | Kind | 负载 |
| --- | --- | --- |
| SendMessage，新输入 | `KIND_INPUT_ACCEPTED` | `{"input_id","client_msg_id","priority":"normal"\|"now","text"}`，编码时不进行 HTML 转义；不是边界，因此已填充的视图会丢弃它，event_seq 为 0 |
| 创建或合并审批的 RequestApproval（worker 链路） | `KIND_APPROVAL_PENDING`（边界） | `{"approval_id","kind":"tool"\|"question","tool","device","tool_use_id","display","reason"}`，问题还会加 `"input_json"`（见 [APPROVAL_PENDING](wire/turns.zh.md#worker-事件载荷)）。合并的工具调用携带 `merged: true`、原审批 ID 和新调用 ID。不同的原生条目 ID 通过 `codex_item_id` 传递 |
| 解析待处理审批的 ResolveApproval | `KIND_APPROVAL_RESOLVED`（边界） | `{"approval_id","state":"approved"\|"denied"}`。QUESTION 审批记录 `{"approval_id","kind":"question","state":"answered","answers":[{"question","selected","other"}],"input_id"}`，其中 `input_id` 是同一事务中写入的 `KIND_ANSWER` 输入（worker 用该 uuid 推送它，因此该回答的 `USER` 视图事件具有 `uuid` = `input_id`），或者 `{"approval_id","kind":"question","state":"dismissed"}`。回答一个不再待处理且未被回答的问题（已关闭、被取代，或因变为只读而过期）会返回 FAILED_PRECONDITION 且不记录任何内容；重复回答或关闭，或关闭一个已回答的问题，都是幂等的空操作 |
| 新的同步提问取代待答的同步提问（QUESTION） | `KIND_APPROVAL_RESOLVED`（边界），每个被取代的审批一个，位于新审批的 `APPROVAL_PENDING` 之前 | `{"approval_id","kind":"question","state":"superseded"}` |
| 工作区准备状态改变或草稿移动 | `KIND_WORKSPACE`（边界） | `{"state","waiting","device","path","repo_url","background","action","error","error_detail"}`。仅限于等待原因或后台标志的变化是短暂的。时间戳等于 `WorkspaceStatus.updated_at_unix_ms` 报告的工作区版本。`{"state":"none"}` 使用移动时间。 |
| ReportKeepalive | `KIND_KEEPALIVE` | `{"outcome","ttl","input_tokens","cache_read_tokens","cache_creation_tokens","context_tokens","duration_ms","message"}`。当报告没有 fork 用量时省略它。 |
| 会话记录达到存储上限或 Codex 线程丢失 | `KIND_SESSION_STATE`（边界） | `{"state":"read_only","reason":"transcript_full"}` 或 `{"state":"read_only","reason":"codex_thread_lost"}`。在此之前，每条待批工具请求和待答问题都会收到一个 `APPROVAL_RESOLVED` 事件，内容为 `{"approval_id","kind":"tool"\|"question","state":"expired"}`。删除时同样记录这些事件。 |

这些 kind（以及 `TURN_INTERRUPTED`、`TURN_STOPPED` 和 `TRANSCRIPT_GAP_ACCEPTED`，还有仅实时的 `KIND_QUEUE`、`KIND_WORKER` 和 `KIND_CACHE` 通告）只由控制面记录：包含其中任何一项的 worker 事件批次，无论持久还是短暂，都会作为 INVALID 丢弃。worker 为 SDK 的用户消息发布 `KIND_USER`。`KIND_BGTASK_OUTPUT` 和 `KIND_TOOL_OUTPUT` 都只能作为临时事件发布。worker 批次只要包含其中任一类型的持久事件，就会被判为 INVALID 并丢弃。

Claude Code 在前台运行 Bash 命令时，`WatchSession` 发送序号为 0 的 `KIND_TOOL_OUTPUT`。客户端用 `output` 中最多 8 KiB 的 UTF-8 文本替换 `tool_use_id` 对应的预览。十进制字符串 `total_bytes` 表示累计写入的字节数，`truncated` 表示预览是否只包含部分输出。最终的工具结果会替换预览。详见[视图事件](wire/turns.zh.md)。

重复的 SendMessage 返回与其输入一起存储的 seq。提交后，服务器向观察者宣布新的持久事件并提示调度器：带新输入 INPUT 的 SendMessage，加上在轮次运行时针对 INPUT_PRIORITY_NOW 的 INTERRUPT（NOW 不会提高中断级别）；审批 APPROVAL；提高了级别的 Interrupt 为 INTERRUPT；只读转换或删除为 RELEASE；RecoverSession 为 INPUT；每次成功的 StopBackgroundTask 为 BGTASK_STOP。[重试消息](features/approvals.zh.md)会指明操作，只有远程会话才会提到设备。工具名为 `request_user_input_async` 的 QUESTION 可以在当前轮次内收到答案。按题目顺序提交答案，每题只能在 `selected` 中传一个选项，或在 `other` 中填写非空白文本，不能同时填写。每组异步问题都独立保留，只有同步提问才会取代之前的同步提问。每个会话最多有 32 条待处理审批，问题也占名额。若 32 条全是问题，需要额外名额的请求会收到 `LIMIT`。待处理请求没有时限（`expires_at_unix_ms` 为零）。名额用满时，在新请求前为最早的待批工具请求记录 `KIND_APPROVAL_RESOLVED`，载荷为 `{"approval_id","kind":"tool","state":"superseded"}`。一次性授权随普通优先级的重试消息排队，在收到消息的那轮结束时作废。SendMessage 拒绝空或空白文本，以及其 INPUT_ACCEPTED 事件负载会超过 256 KiB 负载上限的消息（超限负载的存储形式完全不保留字节，`truncated` 置位）：返回 INVALID_ARGUMENT 并带 `text` 字段违规。检查针对上述编码形式的负载，因此纯文本接受的最大文本是 256 KiB 减去 envelope，带引号、反斜杠或控制字符的文本因 JSON 转义而更小。client_msg_id 不得以 `approval:` 开头，这是审批输入的前缀（INVALID_ARGUMENT，`client_msg_id`）。处理已批准、已拒绝或已被挤出的工具审批会成功且无效果，无论 `approve` 说什么。

UpdateSession 使用项目名称的 ECMAScript 规则进行裁剪，并拒绝空标题、超过 200 个字符、超过 1024 字节以及项目名称中禁止的字符。ListSessions 的页面 token 是不透明的，携带最后返回会话的 keyset。ListApprovals 列出待处理审批，附设备名称。

Session.project_id 在存储中是必需的，并引用 projects。会话及其项目拥有相同的 Web 用户作为 owner。该用户的设备和 worker 服务该会话。服务通过项目进行授权。

SendMessage 按 (session_id, client_msg_id) 去重，保留相同内容，并返回 input_id/event_seq。只读会话拒绝 SendMessage。broken 会话接受但不投递，直到修复。ListSessions 分页（默认 100，最大 1000），可选按 project_id 过滤，按 last_activity_at 降序、然后 session_id 降序排列，使用排他 keyset 游标。默认列表包括未归档会话。设置 `archived=true` 以列出已归档会话，并把每个页面 token 与签发它的归档过滤器一起使用。ListSessions 不设置 `config`。GetSession 返回它。一个 Web 用户最多有 10,000 个会话。ListSessions 和 GetSession 都返回 `project_id`、`title` 和 `last_activity_at_unix_ms`。这两个接口和 UpdateSession 还会返回 `archived_at_unix_ms`（未归档时为零）、`unread`、`read_seq` 以及两项待处理请求数。

| 会话字段 | 统计范围 |
| --- | --- |
| `pending_approval_count` | 待处理的工具审批和同步提问（`AskUserQuestion`、`request_user_input`） |
| `pending_async_question_count` | 不阻塞轮次的 Codex 异步提问（`request_user_input_async`） |

一次请求即使包含多道题，也只计一条。两项合计最多 32 条。如果运行中的会话只有异步问题待答，仍显示为运行中。WatchSession 逐条推送 `APPROVAL_PENDING` 和 `APPROVAL_RESOLVED` 事件。需要刷新计数时，调用 GetSession 或 ListSessions。

最后活动从创建开始，永不倒退。除 KIND_WORKSPACE、KIND_LEDGER 或 KIND_KEEPALIVE 外的每个存储持久事件，以及每个新接受的 user-kind 输入，都会把它设为 max(current, its timestamp)。这包括控制面边界和负载被丢弃的保留事件；短暂或丢弃的事件、审批输入和重复输入提交不会移动它。ListSessions 遍历不是快照。过滤器中保留且活动未变的会话恰好返回一次，已经返回的会话永不会重复。尚未返回、变为活动并移动到游标上方的会话在此次遍历中被跳过，并在刷新时出现。已删除的会消失；游标上方的新会话也会在刷新时出现。只统计待处理请求，最多 32 个。

新的 user-kind SubmitInput 从第一条非空文本行原子地设置空标题：折叠空白、裁剪，并在 60 个 Unicode 代码点处截断，优先选择截断后半部分的最后一个空白，包括前 60 个字符之后紧邻的空白。在移除项目名称中禁止的控制、零宽和双向字符之前先规范化空白；移除所暴露的空白会再次折叠。60 字符限制不包括追加的 `…`，因此硬截断的标题可能包含 61 个 Unicode 代码点（含省略号）。空文本不派生标题；审批输入和重复提交不会设置它。SubmitInput 目前不记录自己的视图事件。UpdateSession 设置 1–200 个字符、至多 1024 字节的裁剪标题；存储的 SetSessionTitle 强制非空和字节上限，字符验证留给服务。显式标题更新不会移动活动，并阻止后续自动命名。

`UpdateProject.ledger_and_issues` 控制项目的 Ledger 与 issue 访问，新项目默认关闭。仅更新该字段无需版本检查，也不会改变项目更新时间。主会话在创建时记录开关值，用于决定 Ledger 快照和 issue 工具是否可用。Agent 继承主会话的值。已有快照、工具和数据都会保留。关闭期间，浏览器的 `IssueService` 读取返回 FAILED_PRECONDITION，消息为 `issues are off for this project`。项目记忆仍然可用。

`GetIssue` 返回的每个 `IssueParticipant` 除了 `agent_session_id` 和 `agent_session_name`，还包含 agent 所属主会话的 ID（`main_session_id`）。

DeleteProject 在一个事务中把项目及其会话标记为正在删除。它在移除过程中丢弃项目的 Ledger 数据，并使项目名称立即可用。该项目中的新会话返回 NOT_FOUND。清扫在其会话和工作区移除请求完成后移除项目。

DeleteProject 在 `remove_workspaces_on` 中接受最多 32 个设备名称。它在请求兼容设备移除其 READY 工作区目录之前，为项目的会话请求停止任务。如果客户端断开，目录操作继续。响应按请求顺序为每个名称返回一个结果，包括重复项。REMOVED 包括已经不存在目录。KEPT 涵盖离线或过时的设备、缺少 READY 工作区以及在共享的 30 秒移除预算内未应答的请求。FAILED 携带设备的移除错误。

DeleteUser 级联删除其空项目，但若任何拥有的项目有会话，则以 ErrHasSessions 拒绝，不删除任何内容；先通过分块删除流程移除这些会话。

到基于项目的会话的开发迁移会删除所有旧会话数据、其调用和设备任务，并重置用户 transcript 总量，因为旧会话无法分配项目；用户、设备、worker 和项目保留。结果检查接受 stopped 以及历史的 completed、interrupted 和 error 值。

WatchSession 严格重放 after_seq 之后的持久事件，然后流式发送实时事件。流在其最后一次重放读取之前订阅进程的事件总线，并仅在其 seq 高于最后发送的 seq 时发送事件，因此重放和实时衔接无缺口或重复；被逐出的事件被跳过。对于持久公告，流只读取存储到已公告的 seq，然后读取在其后排队的事件。短暂事件仅实时发送，相对于公告按发布顺序；在流已通过的公告之前排队的事件被跳过。这种排序是尽力而为：持久事件在其提交后公告，而在两者之间读取存储的流会在该窗口内发布的短暂事件之前发送它。落后的流会丢失短暂事件（每条流最多排队 256 个短暂事件和 256 KiB 负载；更大的永远放不下），但绝不会丢失持久事件。重放为空的流以保活开始，之后每 25 秒无其他消息就会跟随一次保活：一个 kind 为 KIND_UNSPECIFIED、seq 为 0 且无负载的短暂事件，客户端会忽略它。每个 Web 用户至多 32 条流，总计 256 条（RESOURCE_EXHAUSTED）。当会话被删除（也由 DeleteProject 触发）时流以 NOT_FOUND 结束，服务器关闭或约一小时后以 UNAVAILABLE 结束（每条流在 ±10 % 内抽取其生命周期；客户端用 after_seq 重新连接），在其浏览器会话被登出、过期或失去其用户后的 30 秒内以 UNAUTHENTICATED 结束（流会重新检查 cookie 的会话；重新检查算作对该会话的使用，如同任何请求）。30 秒内没有进展的写入会结束流（响应以每块至多 32 KiB 分块写入，每块有自己的截止时间，因此持续读取的慢链路永远不会被切断）。删除和关闭会立即切断进行中的写入。当没有写入进行时，流的最终状态和响应的结束在写入超时下写入，因此不读取的客户端最多可多保留流 30 秒。在写入中途被切断的流不留下状态：客户端会看到传输错误（Connect 的 `unknown`，"unexpected EOF"），而不是 NOT_FOUND 或 UNAVAILABLE。客户端将其视为 UNAVAILABLE 并用 after_seq 重新连接；被删除的会话随后返回 NOT_FOUND。SessionService 的响应不被服务器压缩。重复重放会读取存储，而存储是单个 SQLite 连接；其成本仅受流上限约束。SessionEvent 携带 seq、ts_unix_ms、共享 kind、不透明 payload_json、ephemeral 和 truncated。TURN_STARTED 负载包含 origin。短暂事件的 seq=0，不被存储或重放。超过 256 KiB 的持久视图负载会被截断；在 64 MiB 视图填满后只存储轮次边界，并设置 Session.view_truncated。Interrupt 如[提示](wire/leases.zh.md#提示)中所述提高中断级别。StopBackgroundTask 请求持有者停止一个正在运行的后台任务，如果任务不存在则返回 NOT_FOUND。RecoverSession 接受 broken 会话的 transcript 缺口。

SetSessionsArchived 接受 1 到 1000 个不同的会话 ID。它通过项目检查所有权并原子地应用整批。缺失、外来或正在删除的会话会使该批返回 NOT_FOUND。重复请求的状态会保留时间戳。归档设置 `archived_at`，取消归档清除它并记录 `unarchived_at` 供内部使用。该 RPC 保持最后活动和会话状态不变。客户端会重新获取会话和列表归档状态。被清除的保活开关还会发出一个实时的 `KIND_CACHE` 快照。

SetSessionsRead 使用相同的批大小、不同 ID 和所有权规则。它适用于普通会话的所有状态。标记已读会清除 `unread` 并把 `read_seq` 移到最新的持久 seq，包括对已经已读的会话。把已读会话标记为未读会设置 `unread` 并把 `read_seq` 移到最后一个 TURN_STARTED seq 减一，如果没有轮次则移到零。重复标记未读会保留其位置。已读更改不发出实时事件，并保持活动和归档状态不变。轮次关闭、新的审批或问题，以及向 BROKEN 的转换会在各自事务中设置 `unread` 并保留 `read_seq`。现有会话初始为已读，直到其最后一个持久事件。

创建草稿、把草稿移到不同位置、成功打开终端或添加附件时，服务器都会把草稿的最后活动时间（`last_activity_at`）设为当前时间。上传附件在提交成功时计入活动，把会话文件保存为附件也算一次活动。API 用 `last_activity_at_unix_ms` 返回这个时间。

每日任务和补跑都会先检查草稿。草稿的最后活动时间距今超过七天且没有存活终端时，任务才会删除它和它的附件。设备还必须在线，并已在当前连接上报告终端。设备一直离线，清理就会一直推迟。关闭自动归档也不影响这项清理。草稿不参与自动归档和冷存储。

任务随后在早于用户设置的符合条件的普通会话上设置 `archived_at`，时间从最后活动和最后一次取消归档中较晚者算起。它跳过已归档、正在删除、正在运行、排队中和未读的会话，以及有待处理审批、存活终端或打开的 WatchSession 流的会话。归档在清除开关时发出一个实时的 `KIND_CACHE` 快照。

30 天后，冷存储在 transcript 和持久视图事件中替换用户内联图片和工具输出。对于 Codex，这涵盖 `codex-rollout` 中的原始输出，包括已完成条目和压缩检查点中的副本，以及 `CODEX_ITEM` 视图事件中的输出。已清除的 rollout 记录保留其 schema 和标识符，以便 worker 能重新加载它们。同一任务随后还会清除会话附件的内容（见[会话附件](#会话附件)）。

SendMessage 在插入新输入时取消归档。ResolveApproval 在批准或拒绝待处理的工具审批，或回答或关闭待处理问题时取消归档。两者都在与用户操作相同的事务中这样做。重复、拒绝和后台活动保留归档状态。已归档会话仍然有资格进行真实轮次。

当有带变更的打开 Ledger 或记忆 changeset 时，DeleteSession 需要 `discard_ledger_changes`。到期的 Ledger 收集也需要该标志，READY Ledger 快照在有轮次运行或持有活动租约时同样需要。在这些情况下，省略该标志会返回 FAILED_PRECONDITION 和 LEDGER_CHANGES。仅到期的记忆收集允许删除。成功时它把会话标记为正在删除。ListSessions 会省略它，会话 RPC 返回 NOT_FOUND，打开的观察结束。ListChangesets 中的会话过滤器要求指名项目中有可见会话。

租约清扫在在线设备上请求停止任务，并在其租约结束且没有非终止调用残留时移除会话的行。它在物理移除后记录墓碑 30 天（设备挂起时其任务时间停止，因此长时间休眠仍必须覆盖）。SubmitCall（包括没有 epoch 的调用）拒绝正在删除和已立墓碑的会话。这些会话的任务报告会被丢弃，运行中的报告会触发上报 daemon 上的 StopSessionJobs。临时会话 ID 保留其通常的任务处理。删除设备会将其正在运行的任务标记为丢失。会话移除还会排队清理会话的 Git 引用和设备快照。

## 会话附件

每名用户最多有 100 个待绑定附件，其中的文件夹清单合计最多 100000 条，空文件也计数。超限沿用 `TOO_MANY_ATTACHMENTS`。若附件元数据使消息事件超过上限，`SendMessage` 会对 `attachment_ids` 返回 `INVALID_ARGUMENT`，原因为 `ATTACHMENTS_TOO_LONG`。

`LibraryService` 新增 `ListAttachments(session_id, page_size, page_token)`、`GetAttachment(session_id, attachment_id, version)`、`CopyLibraryAttachment(session_id, item_id, path)` 和 `SaveAttachment(session_id, attachment_id, version, name)`。复制时可指定文件夹内单个文件，保存时可改名。列表返回 `attachments` 和 `next_page_token`，读取和复制返回 `attachment`，保存返回 `item`。附件复用 `LibraryItem`，以 `att_` 开头的 `item_id` 是附件 ID，另含 `source`、`version`、`latest_version`、`versions` 和 `cleared_at_unix_ms`。版本含版本号、原始字节数、文件数和创建时间。省略版本表示最新版本。`GetStorageUsage` 和 `SessionStorage` 单列 `attachment_bytes`。

`ListSessionStorage` 返回的每个 `SessionStorage` 都包含会话的 `name`（同 `Session.name`）和 `parent_session_id`。主会话的 `parent_session_id` 为空，agent 的该字段为其主会话的 ID。

单文件向 `/v1/sessions/{session}/attachments/files?name=…` 发送 PUT，待绑定时使用 `/v1/attachments/files?name=…`。返回 201 和附件的 protojson。文件夹沿用下文的上传流程，`CreateFolderUpload.attachment_session_id` 传会话 ID 或空字符串（待绑定），省略时上传到资料空间。复制时空会话 ID 同样表示待绑定。`ListFolderEntries` 增加 `session_id` 和 `version`。

GET 使用 `/v1/sessions/{session}/attachments/{attachment}`，文件夹成员、打包下载和沙箱预览分别加 `/files?path=…`、`/zip`、`/preview`。预览可带 `path`，所有 GET 均可带 `v`。已清理的内容返回 410 `ATTACHMENT_CLEARED`，保存和列目录返回 `FAILED_PRECONDITION`。会话附件超限返回 409 或 `RESOURCE_EXHAUSTED`，原因是 `TOO_MANY_ATTACHMENTS`。详见[消息附件](wire/sessions.zh.md#消息附件)。

## Library

[library.proto](../proto/circus/v1/library.proto) 中的 `LibraryService` 提供 Library 条目元数据、文件夹快照的一个目录层级、文件夹上传预留与提交，以及按用户的存储总量和会话大小。已登录浏览器对 Connect 调用、流式传输和预览使用相同的会话 cookie 和 Origin 规则。

上传使用 `PUT /v1/library/files?name=…` 和 `PUT /v1/library/uploads/<id>/files?path=…`。两者都要求 Content-Length。后者恰好接受为该路径声明的尺寸。下载路由是 `GET /v1/library/items/<id>`、`…/files?path=…` 和 `…/zip`。所有下载响应都指定附件文件名、octet-stream 和 nosniff。ZIP 条目使用其相对路径和 Store 方法。

浏览器可以用 `GET /v1/library/items/<id>/preview` 预览文件。对于文件夹中的文件，添加 `?path=<relative path>`。PNG、JPEG、GIF 和 WebP 通过其签名识别，并完整返回，最多 20 MiB。一个在初始前缀中可见 `svg` 根元素的 UTF-8 SVG 以 `image/svg+xml` 返回，最多 5 MiB。过大的图片收到 413。前 1 MiB 在不读取其余部分的情况下识别文本。有效 UTF-8 且无 NUL 字节的前缀以 `text/plain; charset=utf-8` 返回。截断处不完整的 rune 会被移除。更长的文件带有 `Circus-Truncated: true`。不支持的内容收到 415。预览响应是内联的，并使用 `Cache-Control: private`、`X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: sandbox; default-src 'none'`。SVG 策略额外添加 `style-src 'unsafe-inline'`。浏览器自行渲染文本，并在 `<img>` 中显示来自 blob URL 的图片。

文件夹上传在一小时空闲后过期，从创建起有 24 小时硬限制。进行中的文件 PUT 会阻止空闲过期，并在其开始和结束时续订空闲截止时间。对活动上传的提交尝试也会续订它。初始空闲截止时间出现在 `expires_at_unix_ms` 中。下载限制为每个用户八个、总计 64 个。停滞 60 秒的上传读取和下载写入会结束传输。

Library 资源拒绝会包含 `google.rpc.ErrorInfo`，域为 `circus`，原因为 `STORAGE_FULL`、`TOO_MANY_UPLOADS`、`TOO_MANY_ITEMS`、`DISK_FULL`，或对于可重试的服务器争用为 `LEDGER_BUSY`。HTTP 传输使用 `Circus-Error-Reason`，状态 413（`STORAGE_FULL` 或 `FILE_TOO_LARGE`）、429（`TOO_MANY_UPLOADS` 或 `TOO_MANY_DOWNLOADS`）、409（`TOO_MANY_ITEMS`）或 507（`DISK_FULL`）。

## 通知

`NotificationService` 与 `ProjectService` 使用相同的浏览器会话和 Origin 检查。每次调用只作用于当前登录用户。该用户的所有浏览器共享通知列表和已读标记。ID 大于已读标记的通知是新通知。通知包含类型和参数，客户端据此用用户的语言显示内容。

- `ListNotifications` 按 ID 降序返回最多 100 条通知和用户的 `seen_through`（初始为空）。`created_at_unix_ms` 是以毫秒为单位的 Unix 时间戳。ID 按字符串比较。
- `MarkNotificationsSeen` 仅在 `through` 大于当前已读标记时将标记推进到该 ID。ID 中的时间戳晚于服务器当前时间时返回 `INVALID_ARGUMENT`。
- `DismissNotification` 删除 `notification_id` 指定的通知，通知已不存在时也成功。
- `DismissAllNotifications` 删除 ID 小于或等于 `through` 的通知。调用时传入上次列表中最新的 ID。

两个接受 `through` 的调用都只把它用作边界。即使对应的通知已被删除、已过期、因超过 100 条上限被淘汰，或属于另一位用户，边界仍然有效。删除通知不会改变已读标记。三个写操作都要求使用带连字符、符合 RFC 4122 变体的规范小写 UUIDv7。无效 ID 会返回 `INVALID_ARGUMENT`。

用户删除项目并要求移除默认目录时，如果有目录被保留或移除失败，`DeleteProject` 会在返回前尝试写入一条 `ProjectFoldersLeft` 通知。通知包含已删除项目的 ID 和名称，以及结果为 `KEPT` 或 `FAILED` 的设备记录。写入失败时，服务器记录错误，不重试。调用仍然成功并返回全部移除结果。如果所有目录都已移除，或用户没有要求移除目录，就不会产生通知。

每次写入只保留该用户最新的 100 条通知。列表不显示超过 30 天的通知。控制面每 10 分钟清理注册令牌和 Web 会话时，一并删除过期通知。

## 会话的 Git 变更

[SessionGitService](../proto/circus/v1/session_git.proto) 读取会话设备上的[工作树](features/git.zh.md)。两种读取都要求用户已登录，拥有未归档的主会话或草稿，且目录已就绪。

- `GetSessionGitStatus(session_id, summary_only)` 返回 `status`。不在工作树内时仅有 `repository: false`。其余情况下给出绝对根路径、相对工作目录、头指针、进行中的操作和各组计数。按冲突、已暂存、未暂存的顺序合计最多列出 5000 条。计数超过列表长度时 `truncated` 为真，包括省略无效 UTF-8 路径和只返回摘要且存在变更的情况。
- `GetSessionGitDiff(session_id, path, side)` 返回当前变更、两侧内容、差异块行号范围和不透明版本。选择 `STAGED` 或 `UNSTAGED`，冲突也用后者。路径相对于仓库根目录，长 1 到 4096 个 UTF-8 字节，使用斜杠分隔，不含 NUL、空段、点或双点段。两侧都为文本或缺失时才有差异块。每侧文本上限为 1 MiB。未跟踪的非空文本只有一个包含所有新增行的差异块。对已跟踪的文件，Git 会应用属性和内容过滤器。如果 Git 把文件视为二进制文件，或统一行尾后补丁仍与返回的文本不符，就没有可供操作的差异块。

| Connect 错误码 | ErrorInfo 原因 |
| --- | --- |
| `NOT_FOUND` | 会话找不到时为 `NOT_FOUND`，所选一侧没有变更时为 `GIT_PATH_NOT_CHANGED` |
| `INVALID_ARGUMENT` | `GIT_MAIN_SESSION_ONLY`，路径或侧别无效时为 `GIT_INVALID_PATH` |
| `FAILED_PRECONDITION` | `GIT_SESSION_ARCHIVED`、`GIT_FOLDER_NOT_READY`、缺少 Git 时的 `GIT_UNAVAILABLE`、两种读取因仓库所有权被拒时的 `GIT_UNSAFE_REPOSITORY`（见[信任仓库](features/git.zh.md#读取哪个仓库)）、在工作树外查差异时的 `GIT_NOT_REPOSITORY` |
| `RESOURCE_EXHAUSTED` | 查询名额用完时为 `GIT_BUSY` |
| `UNAVAILABLE` | 设备离线、断连或 daemon 不支持时为 `GIT_DEVICE_OFFLINE`，设备或控制面超时时为 `GIT_TIMEOUT` |
| `INTERNAL` | `INTERNAL` 表示 Git 或文件读取出错，包括文件不可读或文件是 FIFO 等特殊文件 |

九个写方法均要求登录，认证后返回 `UNIMPLEMENTED`。

## 会话文件

[SessionFileService](../proto/circus/v1/session_file.proto) 的 `ListSessionFiles(session_id, path)` 列出一层目录，返回根目录绝对路径、排好序的条目和截断标记。路径相对于工作目录，空路径表示工作目录。设备会跟随请求路径中的符号链接，无论它们指到哪里。

每个条目都带名称、类型和 `symlink` 标记，只有 `FILE` 带 `size_bytes`。一直留在根目录内的链接按目标类型显示，目标不存在或链接成环时为 `OTHER`。离开根目录的链接显示为 `LINK`，列目录时不访问目标。在根目录以外的目录中，所有符号链接都显示为 `LINK`。目录排在前面，其余条目（含 `LINK`）排在后面，两组各自按名称的字节序排列。

`link_target` 仅供显示，内容是 `readlink` 读出的链接原文，每条最多 4096 字节，每份列表合计最多 2 MiB。daemon 按排序后的条目顺序计算字节数。UTF-8 无效或文本超过剩余额度时，该字段留空，不影响 `kind` 或 `truncated`。

打开 `LINK` 时，用它的相对路径列目录。目标是目录时会返回目录内容。收到 `FILES_NOT_DIRECTORY` 时，用同一路径请求预览。目标不存在或链接成环时返回 `FILES_PATH_NOT_FOUND`，权限不足时返回 `FILES_PERMISSION_DENIED`，超时返回 `FILES_TIMEOUT`。

`GET /v1/sessions/{session}/files/preview?path=...` 要求恰好一个 path 参数。除了上述相对路径，还可以用会话设备上以 `/` 开头的绝对路径。两种路径都会跟随符号链接，可以预览运行 daemon 的用户能读的任何普通文件。路径中的某一项不存在、链接成环或链接过多时返回 404（`FILES_PATH_NOT_FOUND`）。

路径必须是合法的 UTF-8，连同开头的斜杠在内最多 4096 字节。含 NUL、空名称、`.` 或 `..` 的路径无效（`FILES_INVALID_PATH`）。

会话文件预览设置 `Cache-Control: no-store`，沿用资料空间的预览类型和响应头，包括文本截断时的 `Circus-Truncated: true`。预览成功（200）、图片过大（413，`FILE_TOO_LARGE`）和普通文件类型不支持预览（415）时，`X-Circus-File-Size` 返回文件的十进制总字节数。目录或特殊文件的 415 响应以及其他错误响应都不带该头。Linux 的 procfs 和 sysfs 文件按实际读到的字节数计大小，最多计到预览上限再加一个字节。预览的所有 415 响应都不带 `Circus-Error-Reason`，包括不支持的二进制文件。

`GET /v1/sessions/{session}/files/download?path=...` 接受一个预览路径。成功时返回 200，流式发送整个文件，响应头如下。

```http
Content-Type: application/octet-stream
X-Content-Type-Options: nosniff
Content-Disposition: attachment; filename*=UTF-8''<按百分号编码的文件名>
Content-Length: <文件字节数>
Cache-Control: no-store
```

`SaveSessionFileAsAttachment(session_id, path)` 接受相同的路径，存储完成后返回 `attachment_id`、`name`、`size_bytes`。文件名取路径的最后一段。每次保存都会新建一个只有版本 1 的用户附件，即使已有同名附件。保存沿用浏览器上传槽位和配额检查。限制原因包括 `TOO_MANY_UPLOADS`、`STORAGE_FULL`、`DISK_FULL`、`TOO_MANY_ATTACHMENTS`（每个会话最多 1,000 个附件）。与浏览器上传一样，没有事件通知新附件：发起保存的页面自己重新读取会话的附件。

两种操作都沿用预览的访问检查。目录或特殊文件返回 `INVALID_ARGUMENT`（415，`FILES_NOT_REGULAR`）。Linux 的 procfs 和 sysfs 快照最多 64 MiB，其他文件最多 2 GiB。超过上限返回 `RESOURCE_EXHAUSTED`（413，`FILES_TOO_LARGE`）。读取期间大小或修改时间变化返回 `ABORTED`（409，`FILES_CHANGED`）。连续 60 秒没有进展返回 `UNAVAILABLE`（503，`FILES_TIMEOUT`）。开始发送下载正文后发生错误会中断传输。传输总时长没有上限。

下载与附件下载共用每用户 8 个、全局 64 个下载槽位。每条设备链路同时只允许一次浏览器下载或保存。worker 可以使用两个传输槽位，满时排队。浏览器传输不排队。已有浏览器传输、两次 worker 传输同时进行或下载槽位已满时，浏览器请求返回 `FILES_BUSY`（429）。

`SearchSessionFiles(session_id, query)` 返回 `root`、排序后的相对路径 `paths`（最多 200 条）和 `truncated`。查询占 1 到 256 个 UTF-8 字节，至少有一个词，词之间用空白分隔。所有词都必须出现在路径中，不区分大小写。详见[搜索顺序与排除规则](features/files.zh.md#搜索)。

`SearchSessionFileContents(session_id, pattern, case_sensitive, whole_word, regex)` 接受 1 到 1024 个 UTF-8 字节的模式，默认按字面匹配。区分大小写、全词匹配和正则表达式三个开关默认为关。返回 `root`、按路径排序的 `files` 和 `truncated`。每个文件包含相对路径 `path` 和匹配行 `lines`，合计最多 200 个文件、2,000 行。行号 `line` 从 1 开始，UTF-8 文本 `text` 不含行尾换行符。`cut` 为真时，文本是首个匹配附近最多 512 字节的片段。`ranges` 中各区间相对于返回文本，从 0 开始，以 UTF-16 码元计数，含起点、不含终点。

`query` 和 `pattern` 都不能含换行符或 NUL。每用户最多同时搜索八个不同的会话，与文件列表、预览、目录选择、Git 远端查询和会话 Git 读取共用的八个名额分开计算。即使搜索名额已满，同一会话的新搜索也能复用原来的名额。

上限导致搜索提前结束、跳过超大记录或设备用满 30 秒时，daemon 设置 `truncated`。正好 200 个文件或 2,000 行仍能完整返回。单独出现目录遍历错误不会设置 `truncated`。控制面等待 35 秒。输入无效返回 `INVALID_ARGUMENT` 和 `FILES_INVALID_QUERY`，模式编译失败时消息为 ripgrep 的诊断原文。找不到或无法启动 ripgrep 时返回 `FAILED_PRECONDITION` 和 `FILES_SEARCH_UNAVAILABLE`。同一会话内任一种新搜索都会让上一次 RPC 以 `ABORTED` 和 `FILES_SEARCH_SUPERSEDED` 结束。

所有会话文件请求都要求所有者的浏览器登录会话，且主会话未归档、工作目录已就绪、设备在线。RPC 用 `google.rpc.ErrorInfo` 报告原因。HTTP 错误使用纯文本和 `Circus-Error-Reason`。参数无效返回 400，权限不足返回 403，会话或路径不存在返回 404，前置条件不满足返回 409，设备不可用或超时返回 503。查询槽位已满时返回 `RESOURCE_EXHAUSTED`（429）和 `FILES_BUSY`。详见[会话文件](features/files.zh.md)。

## 交互式终端

草稿和普通主会话按相同规则使用终端。移动草稿时，每个终端都以 `TerminalClosed.REASON_SESSION_MOVED` 为原因关闭。草稿在原位置转为普通会话时，已有终端继续运行。

[TerminalService](../proto/circus/v1/terminal.proto) 使用浏览器会话 Cookie。`CreateTerminal` 接收主会话 ID 和列数、行数。可选的 `client_request_id` 最多包含 64 个 ASCII 字母、数字、下划线或连字符。在同一会话中用它重试会等待首次启动完成或返回仍在运行的同一个终端，即使重试时指定了其他目录。调用会等到 shell 启动后才返回终端。

可选的 `directory` 留空或省略时使用会话工作目录。它遵循[会话文件的路径规则](#会话文件)，可以是规范的相对路径或绝对路径，最多 4096 个 UTF-8 字节。设备从会话工作目录解析相对路径，并跟随符号链接。路径格式无效时返回 `INVALID_ARGUMENT`，原因为 `FILES_INVALID_PATH`。运行 daemon 的用户无法进入该目录时返回 `UNAVAILABLE`，原因为 `TERMINAL_START_FAILED`，并附上设备的错误信息。

批量关闭标签页前，对调用者自己的主会话调用一次 `CheckTerminalBusy(session_id, terminal_ids)`。查询不会关闭任何终端。`busy_terminal_ids` 列出有前台程序在运行的终端，`unknown_terminal_ids` 列出因设备离线或查询期间断线而无法检查的终端。两组都按请求顺序去重。已结束或不属于该会话的 ID 会被忽略，空列表不检查任何终端。会话不存在、正在删除或属于他人时返回 `NOT_FOUND`。agent 会话返回 `INVALID_ARGUMENT`，原因为 `TERMINAL_MAIN_SESSION_ONLY`。

关闭任何标签页之前，先就这两组终端一起询问一次。设备离线时，即使不带 `force`，关闭也会立即移除标签页，重连后结束 shell。用户取消时不发送任何关闭请求。确认后，只对用户同意强制关闭的终端使用 `force`。`CloseTerminal` 可以重复调用。不带 `force` 时会再次检查，查询之后才启动的程序仍可能触发 `TERMINAL_BUSY`。先请用户确认，再带 `force` 重试。其他错误原因见协议。daemon 重启导致终端结束时，用户会收到一条含设备名称和数量的 `TerminalsEnded` 通知。

每个页面用 Cookie 和符合[部署设置](operations.zh.md#终端限制)的 Origin 在 `GET /v1/web/terminal` 建立一条 WebSocket 连接。终端 ID 最长 64 字节。每条二进制消息编码一个 `TerminalClientMessage` 或 `TerminalServerMessage`。客户端消息无法解码、未选择消息类型或超过 128 KiB 时，服务器以状态码 1008 关闭连接。服务器每 20 秒发送一次 ping。每次收到 `TerminalList` 都替换整个列表，此后应用打开、更新和关闭事件。订阅、输入或调整大小时，如果 ID 不存在或属于别人，会收到原因为 `REASON_UNKNOWN` 的关闭事件。浏览器会话结束时（服务器每 30 秒检查一次），以及连接约一小时后（上下浮动 10%），服务器会以状态码 1008 关闭连接，客户端重新连接后以新的 `TerminalList` 为准。每个用户最多同时打开 16 条连接，第 17 条会让最早的一条被关闭。

每页最多订阅 16 个终端，第 17 个订阅会让服务器以状态码 1008 关闭连接。续传偏移量从零开始，表示需要的下一个字节。遇到 `reset` 时清空屏幕、回滚历史和解析器状态。确认已消费的输出时，发送需要的下一个字节的偏移量：每消费 64 KiB 至少确认一次，消费了数据后最迟 100 毫秒内确认。每个订阅的窗口为 256 KiB，服务器在上次确认的位置之后最多发送这么多。取消订阅即可停止输出。输入无需订阅，长粘贴要按顺序拆成不超过 64 KiB 的块。下行链路和 daemon 分别为每个终端最多排队 1 MiB 输入。放不下时会丢弃该终端新到的 `TerminalInput`。有视图显示终端、且其尺寸与终端的 `cols` 和 `rows` 不同时，发送 `TerminalResize`。以任一页面最后一次调整为准。详见[终端生命周期和限制](features/terminal.zh.md)。

`AuthService.UpdateSettings` 接受两个可选字段。`terminal_font_family` 的校验规则与代码字体相同，`terminal_font_size` 的范围为 10 到 24 像素。`User` 返回这两个值。默认的空字体名和零字号表示分别跟随对应的代码字体设置。
