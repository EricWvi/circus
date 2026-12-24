# worker 链路上的会话

[English](sessions.md) | 中文

## 会话处理约定

控制面在 `internal/controlplane/sessions` 中实现该约定（调度、租约、每个会话操作），
由 `workerlink` 向其分发，并由调用路由器接纳会话调用。写操作、Attach 和
ResumeLeases 在连接的接收循环中内联执行，按接收顺序，各自位于一个以 5 s 为上限的
存储事务中（超过即 `STORE_UNAVAILABLE`）；读操作（LoadTranscript、ListTranscriptKeys、
GetSessionState、ListDevices 以及 AcquireLease 的 Lease 应答）在循环之外执行，在所有
连接之间最多同时两个。
面向用户的 Connect SessionService（[用户侧 API](../web-api.zh.md#用户侧-api)）由
`internal/controlplane/webapi` 提供。

### 本机模式

无论本机还是远程模式，每个主会话都只使用一台设备，agent 继承主会话的设备。
主会话和 agent 创建后都不能更换设备。`SessionConfig.device` 指定设备名称。

`SessionConfig.cwd` 是会话的启动目录，最长 4 KiB。可运行的租约提供设备上的绝对路径。
默认工作区进入 READY 状态前，Web API 返回 `~/circus/projects/<project_id>`。
agent 的起始目录是 daemon 在创建前解析并检查过的绝对路径，也记录在 `AgentInfo.path` 中。

`SessionState.cwds` 按 `agent_id` 存储当前目录，空 ID 表示主线程。远程 Claude Code
只读取和更新主线程的记录。即使内置子代理执行过 `cd`，后续相对路径仍按主线程的
当前目录解析。每个 Circus agent 都在独立的会话中运行，有自己的工作目录。

本机会话的原生工具在会话的设备上运行，从 `SessionConfig.cwd` 启动。只有与
该设备同机的 worker 才可以：worker 已连接，其机器 id 等于设备的机器 id（设备在线时
为设备实时链路的机器 id，否则为设备身份中存储的那个），该机器没有重复，并且在设备
在线时二者的宿主 boot id 相等或其中一个未知。每个操作系统用户、容器和
`CIRCUS_INSTANCE` 都是各自独立的机器，因此一个设备至多有一个本机 worker。本机会话
不需要其设备在线。当会话的设备在线时，远程会话可以在任何合格的 worker 上运行。控制面
在创建时一次性选定模式，并通过 `Lease.config.local` 下发。

Claude Code 和 Codex 的主会话与 agent 共享同一条未固定放置规则。候选者是已连接的
worker，它运行该 agent 类型，其当前提供方提供该模型和 effort，并且其凭据可读。
ChatGPT 提供方要求其绑定的 worker 已登录。worker 或提供方的容量不影响候选资格。

当候选者的提供方未被配额排除、且其最高适用利用率不超过 80% 时，该候选者是健康的。
健康度量忽略在 30 分钟内就会重置的窗口，将已经过去的重置计为零，并计入重置时间未知
的窗口。如果本机 worker 是健康候选者，会话就是本机的。否则预览会把所有带配额的
候选者一起按配额得分、窗口可用性和负载排序，并取所选 worker 的位置作为会话的模式。
远程候选者要求设备在线。如果所有候选者都被配额排除，则本机 worker 是候选者的会话以
本机模式等待。否则它以远程模式等待。预览报告候选者中最早的一次配额重置。

本机会话只在其设备对应的本机 worker 上运行。当该 worker 离线或不是本机的（另一个
宿主 boot、重复的机器）时，会话以 `worker_offline` 排队；没有其他 worker 会接手。
带显式固定的 Claude Code 主会话只在该 worker 上运行，并且当且仅当该 worker 是其设备
的本机 worker 时才是本机的。来自本机会话的 SubmitCall 与任何会话调用一样经过相同的
围栏和准入。daemon 仍在租出之前准备工作目录，并提供路径选择器。

### 提供方与启动环境

每个提供方属于一个 Web 用户。worker 为每种 agent 类型选择一个提供方。主会话和 agent
会话的创建从所请求的模型推导出 agent 类型。

#### Claude Code 提供方

Claude Code 提供方属于一个 Web 用户，携带一个凭据外加自定义变量：一个 API 端点
（`ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`，以及
`ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL` 别名），或者 Claude 订阅的长期
OAuth 令牌（`claude setup-token`），后者只设置 `CLAUDE_CODE_OAUTH_TOKEN`，不设置任何
`ANTHROPIC_*` 变量，因此 CLI 使用 Anthropic 的端点。其自定义变量不得命名为
`ANTHROPIC_*`（`env[i].name`；此前已存储的这类变量会被排除在启动环境之外）。一次更新
可以在二者之间切换；此时需要另一个凭据的 secret。过期或被撤销的令牌不会被检测到：
CLI 的认证错误会结束该轮次。控制面加密存储其 secret，并且从不在用户侧 API 上返回它们。
提供方只是普通配置：worker 的 agent 一次使用一个提供方，由用户选择
（`MachineService.SetWorkerAgentProvider`），而会话选择的是模型（`SessionConfig.model`，
必填）和 effort，而不是提供方。没有本机登录：Claude Code 没有提供方的 worker 不运行任何
会话。每个会话都选中一个真实模型 ID。每个 worker 上报其已安装 agent 在某个提供方下
提供的模型。控制面接受针对 worker 当前提供方配置的 `ModelsReport`，并替换该 worker 此前
针对该提供方的列表。不同的 worker 可以提供不同的模型。`Provider.worker_models` 按 worker
ID 顺序显示正在使用该提供方的已挂接 worker 的上报。CreateSession 也可以使用来自已断开
worker 的已存储上报。agent 创建使用来自已挂接 worker 的上报。如果两种类型都提供该
模型，Claude Code 胜出。对于不可用的模型，CreateSession 在 `config.model` 上返回
INVALID_ARGUMENT；当提供的类型不一致时，在 `config.agent` 上返回 INVALID_ARGUMENT。
agent 创建返回 `MODEL_UNAVAILABLE`，并指引调用方使用 usage 工具。速度和推理强度必须由符合放置条件的同一条模型记录同时支持。

创建主会话或 agent 时，如果没有指定 effort 或传入空字符串，控制面会在存储前补齐。
优先使用租约或预选的提供方和 worker 上报的模型记录，没有预选时按目录顺序取首条符合速度和放置条件的记录。
Codex 优先使用模型支持的 `default_effort`。Claude Code 和 Codex 随后都优先使用
`supported_efforts` 中的 `medium`，否则取第一档。列表为空时使用内部默认值 `medium`。

目录变更后，调度器优先匹配原有选择。模型仍可用但设置失效时，授予租约时将不支持的速度改为 Standard，
将不支持的推理强度改为该模型的起始档位。主会话收到 `setting_changed`，agent 的速度回退写入通知中的 `<speed>` 行。

usage 工具接受一个可选的 agent 类型列表，并为每种类型和模型返回一个
`AgentReply.Usage` 条目，最多 128 个。条目先按 agent 类型排序，再按提供方 ID 和 worker ID
顺序中的首次提供排序。每个条目报告适用的配额窗口，还报告调度器为使用主
会话的设备的新 agent 会选择的那个 worker 上的速度和推理强度。预览像创建时一样选择本机或
远程放置，跳过容量门控，并且没有缓存亲和性或 worker 固定。如果配额阻塞了所有其他
方面可用的提供方，该条目报告本机与远程候选中最早的重置时间以及该提供方适用的窗口，
外加所提供的速度和推理强度的并集。如果达到链路的应答字节上限，应答以最后一个完整放得下
的条目结束。调度器为每个租约选择提供方。在租约存活期间，agent 列表显示该租约提供方
的名称。

`ProvidersWanted` 在 Attach 时跟随 `AgentsWanted`，并在分配、绑定和配置变更之后、以及
worker 上报不同的 agent 版本或模型列表时重复。它列出已安装 agent 的已选提供方，以及
绑定到支持 Codex 的 worker 的 ChatGPT 提供方。每个条目携带当前配置版本，以及针对该
配置已经上报的任何 agent 版本。worker 级的 `GetLaunchEnv` 返回提供方配置及其版本，
对 Claude Code 探测也是如此。配置变更会隐藏先前的模型上报，直到 worker 再次上报。

- **调度。** 当 worker 拥有其当前 boot 的一条活的、已挂接的连接时，它是在线的。会话只会
  提供给这样的在线 worker：其 agent 已安装，并且已针对所选提供方上报该会话的模型。
  提供方必须能够成功解密，并且在控制面范围内持有租约的会话数少于其 `max_sessions`。
  本机会话只在其设备对应的本机 worker 上运行。带未过期缓存的未固定 Claude Code 会话
  在缓存提供方还有余量、其配额允许该模型、且其最高适用利用率不超过 90% 时优先选择该
  缓存提供方。否则调度器依次优先选择：带有可评分窗口的提供方，然后是带适用但不可评分
  窗口的提供方，最后是没有适用窗口的提供方。每个得分是各可评分窗口中到重置为止每小时
  剩余比例的最低值。连接负载，然后是连接顺序，用来打破平局。只有当没有 worker 能接手
  该会话时才请求空闲释放。AcquireLease 在其事务中再次检查 worker 的提供方、模型、配额和
  上限（`PROVIDER_UNAVAILABLE`、`PROVIDER_EXHAUSTED`、`PROVIDER_FULL`），对于本机会话的
  新持有者，还检查该 worker 是否如调度器对链路的实时视图所示是本机的
  （`PROVIDER_UNAVAILABLE`）。配额拒绝不会影响已持有的租约。租约记录该提供方，并在结束
  之前计入其上限。无法租出的会话保持 QUEUED 并带有 `queue_reason`，由瞬时的
  `KIND_QUEUE` 事件（`{"queue_reason":"<name>"}`）公布：当没有活着的 worker 可以运行它时
  为 `worker_offline`，否则为走到最远的在线 worker 所缺少的东西，按此顺序：
  `agent_not_installed`、`no_provider`、`model_unavailable`、
  `provider_secrets_unreadable`、`quota_exhausted`、`provider_full`。被拒绝或已用满的适用
  窗口在其重置时间处于未来期间会排除该提供方。一旦其所有阻塞窗口都重置，提供方重新
  开放。最早这样的提供方重置时间出现在 `Session.queue_resets_at_unix_ms` 中，并以十进制
  字符串 `resets_at_unix_ms` 出现在配额队列事件中。原因或重置时间的任何变化都会产生
  一个事件。如果调度器发现提供方快照已过期，就会丢弃本次评估结果，保留原有的
  排队原因和重置时间，不发出 Offer，再从头评估会话。连续变更或唤醒队列已满时，
  重试可能推迟到回退扫描。调度器大约每 30 秒执行一次回退扫描，同时检查已到期的
  重置时间。如果每个合格的
  worker 都已经用满其 Attach 的 `max_sessions`，在没有可请求回来的空闲租约、也没有相关
  请求未完成期间，原因为 `workers_full`。提供方变更或 worker 新的提供方选择会重新评估该
  用户排队的会话。在 AcquireLease 因 `PROVIDER_UNAVAILABLE` 被拒绝之后，控制面只有在
  提供方、worker 的提供方选择或会话的模型发生变化时才会再次向该 worker 提供该会话，
  在此期间会话以该拒绝的原因等待；在一次这样的拒绝后，worker 会让该会话的 Offer 等待
  大约 2 秒（期间到达的 Offer 在等待结束时被接受）。当会话等待一个已满的提供方，或
  其所有合格 worker 都已用满其 Attach 的 `max_sessions` 时，控制面可以请求一个空闲租约
  （`WorkerEvent.ReleaseIdle`）。如果某个活着的已挂接 worker 有余量用它运行等待中的会话，
  提供方等待可以回收在该提供方下获得的租约。worker 容量等待可以回收某个合格 worker
  连接上的租约。控制面针对两个限制，为每个等待中的会话请求一个空闲租约。它先尝试尚未
  请求过的租约，再重试请求已超时的租约。在每一组内部，它优先选择没有 `keepalive_hold`
  的租约。同一优先级内，它优先选择同时释放两个槽位的租约，然后是最近活动最少的租约。
  如果使用该已满提供方的所有 worker 都已经占满其全部槽位，该会话等待一个同时释放两个
  槽位的租约。请求的有效期最多 30 秒。连接关闭或断开、租约在另一条连接上恢复、或一个
  新的轮次，都会结束该请求。租约必须绑定到当前 boot 的一条活的已挂接连接，且没有待处理
  的 Nudge 原因。此处的空闲是指：状态为 IDLE，没有待处理或已被取走的输入，没有其通知尚未持久化的已结束作业，没有记录在租约
  epoch 上的后台任务，并且没有仍需应用的 ledger 合并或丢弃。待批工具请求和待答问题都不阻止回收，重试或回答会让会话重新排队。控制面在发现会话处于等待
  状态时、在已持有会话的轮次或后台任务结束时、以及在每一轮回退扫描中只要有会话在等待
  时，都会发出请求；一个轮次的开始会作废其租约上未完成的请求。与
  `worker_disconnected_at_unix_ms` 及其 `KIND_WORKER` 事件（"围栏与租约"下的
  **已断开持有者**）一样，它保存在内存中，并在 GetSession、ListSessions 和写操作返回的
  每个 Session 上填充。这种调度状态在重启之后由租约重建。
- **启动。** 在每次 CLI 启动之前（新会话、恢复、替换查询），持有者调用 `GetLaunchEnv`，
  它返回租约提供方的变量。持有者先移除继承来的认证和端点变量，然后设置返回的变量。
  应答包含 secret，绝不记录日志或发布。`PROVIDER_UNAVAILABLE`（提供方的 secret 无法解密，
  或它不再提供该会话的模型）意味着不启动 CLI，并以 `REASON_PROVIDER` 释放。
- **模型与 effort。** CLI 以 `SessionConfig.model` 作为其模型启动，并以
  `SessionConfig.effort` 作为其 effort。
- **模型上报。** 当 `ProvidersWanted` 显示的已上报版本与已安装 CLI 的版本不同时，Claude
  Code 进行探测。worker 获取启动环境，以无提示方式启动一个 CLI，调用
  `supportedModels()` 并关闭它。它也会在租约下的 CLI 启动之后上报。它在 SDK 表中查找
  值分别为别名 fable、opus、sonnet 和 haiku 的行。它按要求原样上报该行解析出的模型 ID，
  包括任何上下文后缀，以及其显示名。每个完整 ID 的第一个条目被保留。没有匹配行的别名不
  贡献模型。上报包含来自 `GetLaunchEnv` 的 agent 版本和配置版本。控制面在收到时给上报
  打上时间戳，并检查该连接能否使用该提供方。写入方为每个 worker 和提供方保留一个待处理
  的上报，优先选择最新的配置，然后是最近的接收时间。它在存储上报之前重新检查访问权限和
  配置。当所提供的模型列表变化时，排队的会话会被重新评估。
- **用量上报。** Claude Code 针对来自 `rate_limit_event` 的会话 ID 和 epoch 发送单向的
  `ProviderReport`，带有统一窗口。每个窗口包含作为分数的利用率、以 Unix 毫秒表示的重置
  时间和状态。账户窗口适用于每个模型。`seven_day_overage_included` 窗口以特定于模型的
  名称上报，设置 `model_scoped`，其 `model_match` 从正在运行的模型的 ID 推导。当该非空的
  匹配出现在正在调度的模型的小写 ID 中时，它才适用。模型发现只上报模型。每个上报携带
  该事件的账户窗口和至多一个限定窗口。写入方替换账户集合，并按名称跨 worker 合并限定
  窗口，因此仅账户的上报会保留已存储的限定窗口，仍受上限约束。16 个窗口的上限先保留
  账户窗口，随后按最近接收顺序保留限定窗口。已过去的重置会清除用于调度的利用率，并使
  用上报的时长或从窗口名称推断的标准时长推进估算的重置时间。重置时间未知的窗口以及时长
  未知的已过期窗口没有得分。控制面在收到时检查租约，并在应用上报时再次检查。它在收到时
  用自己的时钟给用量打上时间戳，并将利用率限制在 1。对凭据、secret、base URL、scheme 或
  环境的更改会清除已存储的用量，并推进该账户的凭据版本。每个租约在获取时记录该版本，
  在已被取代的版本下提交的上报会被丢弃。对名称、容量或模型别名的编辑会保留用量和凭据
  版本。用量跨重启持久化。模型上报和用量上报都是尽力而为，不需要操作槽位或读许可。较旧
  的模型上报不能覆盖同一配置的较新上报。可能影响排除、重置时间或缓存亲和性的配额变化
  会重新评估排队的会话。

- **会话的租约。** `Session.lease_provider_id` 和 `Session.lease_worker_id` 在读取时标识
  活租约的提供方和 worker，包括在控制面重启之后。没有活租约时二者都为空。GetSession、
  ListSessions 和写操作会填充它们，以调度器的时钟判断租约，因此它们与调度器对哪个租约
  是活的判断一致（新会话没有租约）。这些字段按需读取。Web API 的其他租约检查（某提供方
  的 `leased_sessions`、租约存活期间删除该提供方）使用 Web API 的时钟，在生产环境中它与
  真实时间相同。
- **变更。** 提供方编辑会作用于下一次 CLI 启动；正在运行的 CLI 保留其环境，降低
  `max_sessions` 不会撤销任何租约。为 worker 的 agent 选择另一个提供方不会影响已持有的
  租约。它从下一次获取起生效。每条用户消息可以选择该会话类型的一个模型和一个 effort。
  SendMessage 会针对活租约的提供方和 worker 检查变更，包括在 worker 更改其提供方分配之后。
  缺失的模型在 `model` 上返回 FAILED_PRECONDITION。不受支持的 effort 在 `effort`
  上返回 INVALID_ARGUMENT。没有租约时，控制面使用已存储的模型上报来检查 effort，调度器
  评估最新的模型。即使目录发生变化，Codex 也接受其当前模型和 effort。在同一事务中，
  新用户消息上出现的每个字段都会更新会话配置，以及更早的、尚未被首次取走的用户输入的
  投递选择。只指定模型或显式传入空 effort 时，控制面先补齐起始档位。两个字段都省略时沿用当前设置。已取走的输入在重新投递时保留其选择。
  重试会比对原始请求，不会重新应用选择。TakeInputs 返回投递选择。省略的字段保留正在
  运行的 CLI 的值。选择变更保留租约和 epoch。创建重试
  比对原始模型、effort、权限模式和速度档位。当无租约的队列有 31 个未关闭输入时，下一条
  用户消息必须选择或保留一个由分配给某 worker 的提供方所提供的模型，而该 worker 受会话
  固定所允许。对于不可用的模型，审批输入和回答输入也保留最后一个普通槽位可用。当选择
  所提供模型的用户消息仍能填充保留槽位时，非延后的附注可以使用其八个溢出槽位。

#### Codex 提供方

凭据变体和 worker 绑定是固定的。API-key 提供方存储加密的 OpenAI Platform key，并向
浏览器暴露其最后四个字符。ChatGPT 提供方绑定到同一用户中一个上报支持 Codex 的 worker。
ChatGPT 凭据和刷新保留在该提供方 worker 侧的 `CODEX_HOME` 中。Codex 提供方的 `env` 为
空。ChatGPT 提供方只能分配在其绑定的 worker 上，包括在已登出时。在分配、租约或登录/登出
操作期间，删除会被拒绝。

worker 级的 `GetLaunchEnv` 也允许当前 Codex 租约的提供方。对于 API-key 提供方，应答包含
`codex_api_key`。带租约的 `GetLaunchEnv` 会让请求的 `provider_id` 为空，并检查会话的模型
和 effort 以及 ChatGPT 账户的当前登录。在提供方拒绝之后，worker 不启动或恢复任何线程，
并以 `REASON_PROVIDER` 释放。

Codex 在 app-server 启动时以及运行期间每 30 分钟读取一次 `model/list`。当列表变化时它
发送 `ModelsReport`，按 app-server 顺序最多 32 个模型，包括显示名、受支持和默认的推理
effort、默认模型和服务层级。单独的 `CodexProviderReport` 消息按
`(codex_limit_id, name)` 携带账户观测和至多 16 个用量窗口。登出或上报账户需要登录会清除
用量。观测不改变提供方配置版本。每个 Codex 用量快照替换整个先前的快照。Codex 的桶目前
适用于该提供方上的每个模型。因此一个达到 100% 的桶可能阻塞其他模型的租约。

Codex 租约要求 worker 上已安装 agent 且已分配提供方。在本机模式下，worker 必须是会话
设备的本机 worker。在远程模式下，新租约要求 daemon 在线，否则会话以 `DEVICE_OFFLINE`
排队。模型和 effort 必须在 worker 的模型上报中可用。ChatGPT 还要求来自所绑定 worker
当前挂接的 `LOGGED_IN` 确认。初始放置遵循[本机模式](#本机模式)。Codex 会话不携带
worker 固定，并且在不设过期时间的情况下，依次优先选择其最新租约的确切 worker 和提供方、
该提供方在任意 worker 上，然后才是普通的配额和负载排序。这些偏好只在能够立即接受 Offer
的候选者之间适用，因此一个已满的上次 worker 会立即让位。当提供方被配额排除、或其最高
适用利用率超过 90%（包括重置时间未知的窗口）时，这两个偏好都会关闭。

#### 远程 Codex 隧道

远程 Codex 租约包含 `Lease.device_id`，即已认证的设备 id。worker 在恢复租约之后
在其最新的已挂接连接上打开一个隧道。控制面要求存在同一用户和同一设备的远程 Codex
会话的未过期租约。它把 `OpenCodexTunnel` 连同已认证的 worker 和 boot id 转发给该设备的
daemon。中继原样转发 JSON-RPC 字节，并检查绑定、帧序列、确认和重新挂接游标。

隧道帧是不分片的 envelope。数据每帧最多携带 192 KiB，envelope 上限为 192 KiB + 128 字节。
其他隧道 envelope 的上限为 8 KiB。每个方向只在 `Opened` 之后获得一个 credit，并在当前帧
完成写入目的地之后获得下一个 credit。端到端确认独立于 credit 推进。停止读取的目的地只会
挂住当前帧。中继在授予 credit 之前预留内存，并在帧被写入或丢弃时释放。它允许每条物理
链路最多 16 个已绑定或正在打开的隧道，每个方向 1 MiB 的数据归属，每条链路 32 MiB 的数据
归属，以及每个隧道 64 KiB 的控制存储和每条链路 1 MiB。隧道预留最多可以使用每个共享
wire 池的四分之一，并为其 `MinBudget` 容量留出用于普通流量的空间。

写入方给予心跳和紧急控制优先级，在就绪的隧道键之间轮转，并在两类都就绪时每八个普通帧
调度一个隧道帧。大控制消息的分片计入这八个帧。当另一类没有工作时，任一类都可以写入。
在同一个键内，确认和 credit 可以越过同一绑定的数据。除此之外，打开的订单与结果、数据
与生命周期消息保持其顺序。

链路丢失时，中继挂起幸存的端点，丢弃排队的数据并归还 credit。重新挂接是显式的，并在
每个方向携带最后接受的序列。更新的物理连接会隔离旧的绑定。端点重放窗口保留未确认的帧，
daemon 将挂起的进程最多保留两分钟。控制面将保留或正在打开的 id 限制为每个 worker 和每个
设备 64 个。

最后一个授权租约结束会发送 `LEASE_ENDED`。daemon 可以复用该空闲流十分钟，但受任何更早的
挂起截止时间约束。设备撤销、worker boot 替换以及授权检查失效都是终止性的。中继将已知的
关闭投递给幸存的端点，在 `Opened` 之前检查权限，并在中继期间缓存该权限。租约释放、租约
迁移以及转为只读会在提交之后、应答之前使受影响的路径失效。取消 Attach 即使物理连接保持
打开，也会对该隧道链路进行围栏。身份事件会立即作废缓存。一个后台批次以五秒的会话存储
超时读取 worker 和设备的权限。已建立的路径在连续失败超过五秒之后以
`AUTHORITY_UNAVAILABLE` 关闭。在重新挂接之前仍在途的数据会被丢弃，直到新的 daemon
`Opened`。被释放的 credit 按轮转为等待中的方向服务。

共享池内的配额允许在普通流量占用其容量时接纳未绑定的隧道控制消息和应答。如果接收配额
本身已满，Open 只留下一个有界的拒绝通知。待处理的拒绝和关闭在任一读取方中都会重试而
不等待。

对于以中断结束的远程 Codex 轮次，`ReportTurn` 可以设置 `codex_environment_disconnected`。
控制面会在结束该轮次的事务中插入延迟的 `codex_environment_disconnected` 附注。当控制面
已记录该轮次的终止性隧道丢失时，租约围栏也会插入它。会为启动轮次的下一个输入保留一个
待处理附注。它不影响会话的归档和调度状态。

#### Codex 账户操作

浏览器用 `StartCodexLogin` 启动一次设备码尝试，并可以用 `GetCodexLogin` 或
`WatchCodexLogin` 读取或流式获取快照。控制面在内存中保留每个提供方的最新尝试。所绑定的
worker 必须已挂接且安装了 Codex，并且账户必须已登出。每个提供方同一时间只能有一个账户
操作处于活动状态。控制面向该连接发送 request_id 为 0 的 `CodexAccountCommand`。它按接收
顺序接受同一操作 id 和同一挂接的 `CodexAccountUpdate`，与提供方上报一起。

worker 有两分钟时间发出质询。尝试在设备码过期时间或自其开始起 15 分钟中较早者到期。
验证 URL 和验证码只出现在等待用户的快照中，绝不持久化或记录日志。`CancelCodexLogin`
请求取消并返回当前快照。已确认的登录可能在取消期间成功。两分钟内没有取消确认会使尝试
到期。到期会要求 worker 取消，断开连接会以失败结束该尝试。关闭一个 watch 不会停止该
尝试。

`LogoutCodex` 最多等待账户命令的应答两分钟。它拒绝被租约或登录使用的提供方。在登出期间，
获取操作不能使用该提供方。成功时，控制面清除账户详情、目录和用量。在超时或断开之后，
需要一份新的账户上报来确认账户状态。

#### 远程 Codex 执行

当远程 Codex 租约取到可执行输入时，worker 打开一个原生 exec-server 隧道。它使用
`Lease.device_id` 和 worker 固定的 Codex 制品清单。仅有一条断开附注时，输入保持
待处理，而不会打开隧道。如果设备离线，或隧道在建立期间过期，worker 会上报不可用并以空闲
方式释放租约，以便控制面可以将待处理输入排队。该设备上的其他租约共享该流。最后一个租约
结束之后，worker 发送 `NO_LEASES`，并将流状态最多保留十分钟。这使后续租约可以复用设备
进程及其 initialize 交换。

每个方向将 UTF-8 JSON-RPC 对象限制在 64 MiB，并将其切分为每块至多 192 KiB 的数据块。
数据 envelope 上限为 192 KiB 加 128 字节，控制 envelope 上限为 8 KiB。一个中继 credit
允许一个数据帧。每个端点保留最多 8 MiB 的序列化 Data 和 64 个未确认帧。端点在部分消息
被保留后确认它，并在完成帧交给本地 sink 后确认该完成帧。物理重连之后，worker 在
`ResumeLeases` 完成之后，才用相同的隧道 ID 及其接收游标重新打开。每个端点在生成新帧
之前先重放其未确认的帧。worker 保留部分消息，并在两分钟的挂起窗口内保持环回 WebSocket
打开。

app-server 连接到 worker 的、经 token 认证的环回 WebSocket。worker 缓存第一次成功的
exec-server initialize 结果，并在每个新请求 ID 中复用它。每个远程 app-server 都有一个
worker 拥有的环境配置，带有 `include_local=false`，且以其设备为唯一默认值。worker 在
注册设备时轮换端点 token，隔离 bootstrap 套接字，并通过 `environment/info` 检查就绪
状态。每个线程启动和轮次启动都显式选择该设备及其启动目录。恢复会提供设备 cwd，并在向
app-server 发送输入之前用 `thread/settings/update` 重新应用绑定。

在终止性隧道丢失或运行中轮次的 app-server 环境断开时，worker 请求一次原生中断。如果
该丢失决定了结果，worker 报告带 `codex_environment_disconnected` 的 `INTERRUPTED`。控制面
随该轮次结束记录断开附注。

#### Codex 会话设置与审批

Codex 主会话的权限模式接受 `full-access`（也是空默认值）、`ask` 或 `auto-review`。会话
配置对全访问返回空字符串。沙箱始终是 `danger-full-access`。全访问使用审批策略 `never`，
审查者为 `user`。ask 使用 `on-request`，审查者为 `user`。auto-review 使用 `on-request`，
审查者为 `auto_review`（Guardian）。Codex agent 使用全访问。

主会话通过 UpdateSession 更改权限模式和速度。默认速度为 `standard`。模型通过 `supported_speeds` 上报额外速度，通过 `supported_efforts` 上报可选推理强度。SendMessage 可同时设置速度，省略时保留原档位，切换到不支持该档位的模型时退回 standard。显式请求不可用档位会被拒绝。重新投递时沿用实时速度设置。租约持有者收到 SETTINGS 提示后读取 SECTION_SETTINGS。Claude Code 立即调用 `setPermissionMode`，上报初始化、切换结果和状态消息中的权限模式。它通过 `applyFlagSettings` 设置 `fastMode`，并在下一轮根据 init 或 result 上报。Codex 立即发送 `thread/settings/update`，读取 `thread/settings/updated`，在下一轮开始时使用会话设置的快照。Fast、Ultra Fast 和 Standard 分别请求 `priority`、`ultrafast` 和 `default`。轮内追加消息沿用本轮设置。

ReportSettings 为每个观测值附上对应的选择值。控制面忽略过期上报。两者不一致时，控制面将选择改为实际值并记录持久通知。没有租约时选择立即生效。Agent 保留创建时的设置，使用 ReportTurn.speed。

在 ask 模式下，worker 立即拒绝 Codex 的审批请求，并记录一个 TOOL 审批。用户的批准会
排队一次重试并添加一个一次性 grant。ConsumeGrant 优先使用回调的 approvalId，缺省时使用 itemId。两者不同时，RequestApproval 用 `codex_item_id` 另传原生条目 ID 供卡片关联。重试以相同的工具、设备
和键消耗该 grant。本机 Codex 使用空设备，远程 Codex 使用会话的设备。工具和 SHA-256 匹配键
定义在 worker-link proto 的 `RequestApproval` 上。Guardian 审查以 `CODEX_REVIEW` 事件到达
视图。Circus MCP 工具使用审批模式 `approve`。附件上传无需审批。

worker 为 Codex 主会话启用 `features.default_mode_request_user_input`。一个
`item/tool/requestUserInput` 请求会变成针对 `request_user_input` 的 QUESTION 审批。worker
立即告知 Codex 用户稍后回答，并要求它结束该轮次。待处理事件携带原始 JSON 问题，包括 ID、
标题、文本和选项。Web 按顺序为每个问题回复一个条目，逐字写出该问题的文本。每个回答可以
选择一个所提供的标签，并包含自由文本。没有选项的问题只接受自由文本。控制面为每个问题
写一个 ANSWER 输入，先是有引号的提问文本及其 ID，随后是其有引号的回答。新的同步提问会取代原先待答的同步提问。

带有题目的异步消息会生成独立的 `request_user_input_async` 审批。每题可以选择一个选项或自行填写。
答案以原生格式插入当前轮次或开启下一轮。详见[审批与提问](../features/approvals.zh.md)。

#### Codex 线程状态与事件

`PatchSessionState.codex_thread_id` 在第一个输入之前记录本地 app-server 线程 id。重复该 id
是幂等的。显式空值、不同的 id，或针对另一种 agent 类型的写入，都是无效的。
`SessionState` 与标量字段一起返回它，包括在租约上也如此。Codex 在 `codex-rollout`
transcript 子路径下镜像其 rollout，每个 `TranscriptEntry.json` 对应一行 rollout，`uuid` 为
空。worker 可以在恢复线程之前用 `LoadTranscript` 重建本地文件。如果 worker 和 transcript
存储都没有记录的 rollout，一次被围栏的 `REASON_CODEX_THREAD_LOST` 释放会将会话设为只读，
并发布原因为 `codex_thread_lost` 的 `KIND_SESSION_STATE`。agent 还暴露
`AgentInfo.codex_thread_lost`。

`CODEX_ITEM`、`CODEX_ERROR` 和 `CODEX_REVIEW` 是持久的。`CODEX_DELTA` 是瞬时的。标志不
匹配或在不同的 agent 类型上使用，会消耗并拒绝该批次。Item 携带原始 app-server item 对象，
错误携带原始通知参数。审查携带针对 `item/autoApprovalReview/started` 和
`item/autoApprovalReview/completed` 的 `{method,params}`。Codex 从
`thread/tokenUsage/updated` 发布带有 `last.totalTokens` 和 `modelContextWindow` 的
`CONTEXT`。它省略压缩点，并在轮次结束时存储最新的上下文。worker 在结束轮次之前发布一个
持久的 `RESULT`，包含其最终回复、错误字符串、时长、用量计数和任何已知成本。如果租约在其
结果到达之前结束了某个打开的轮次，控制面会在该轮次边界之前记录一个被中断的结果。
`session_read` 在现有 transcript 页限制内渲染持久的 Codex item 和错误。

## 消息附件

`SendMessage.attachment_ids` 按顺序列出最多 10 个不同的用户附件 ID。正文可为空。首条用户消息可绑定同一用户名下未过期的待绑定上传。控制面在同一事务里验证归属、绑定、写入输入和 `INPUT_ACCEPTED`。相同的 `client_msg_id` 必须重放相同列表。

`INPUT_ACCEPTED` 和 `USER` 在原 JSON 顶层增加可选的 `attachments` 数组。每项包含 `id`、`name`、`kind`（file 或 folder）、`source`（user）、`version`（1）、`size_bytes`、`file_count`。用前者的 `input_id` 和后者的 `uuid` 关联。`ATTACHMENT_TRANSFER` 是临时事件，载荷为 `{"input_id":"…","active":true}`，结束时为 false。
