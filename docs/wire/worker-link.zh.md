# Worker 链路

[English](worker-link.md) | 中文

## Worker 链路操作

每个 `SubmitCall`、`CallQuery`、`CancelCall`、`Attach`、`SessionRequest`、
`ResumeLeases`、`ListDevices` 和 `AttachmentRequest` 都会开启一个由 worker 信封的
`request_id` 命名的**操作**；`Unwatch` 命名一个打开的操作。
在新的会话操作中，只有 Attach 是流；其余每个都恰好得到一个 SessionReply。
AttachmentRequest 得到一个 AttachmentReply。SubmitCall 保留其现有的流。
`CancelCall` 和 `CallQuery` 也是 daemon 链路使用的消息，因此该 ID 只
位于 worker 信封上。

**请求 ID**（`workerlink.operations`）：
- 由客户端选择：非零，且客户端 MUST NOT 在一条连接上复用请求 ID。每连接从 1
  开始的计数器即可满足此要求；Go 客户端正是这样做的。
- 为何绝不复用：在 `Unwatch` 之后，旧操作的一个更新可能已经在路上
  （服务器可能已释放槽位并正在发送最后一个回复，或有一个 Submit 更新已越过其最后一次
  检查）。在复用 ID 的情况下，该更新会被路由到新操作：客户端会把它当作
  新操作的回复或终态更新并在本地结束它，而服务器仍持有其槽位，于是
  客户端记录的打开操作数会低于服务器，之后的一个操作就会触达上限并关闭
  链路。
- 开启操作的业务上行带 `request_id = 0` 会关闭链路。ProviderReport、ModelsReport、CodexProviderReport 和 CodexAccountUpdate
  是单向的，携带 0；开启操作的载荷其 ID 命名了一个仍处于打开状态的
  操作时也是如此（服务器只能检测对打开 ID 的复用）。
- 每个 `CallUpdate`、`SessionReply`、`AttachmentReply` 和 `WorkerEvent` 都携带
  其所应答操作的 `request_id`（同一调用上的两个操作会得到各自的
  更新）。WorkerEvent 使用 Attach 的 request_id。Hello、Welcome、Reject、
  Heartbeat、Fragment 和 CodexAccountCommand 帧携带 0。
- 除未经请求的 CodexAccountCommand 外，客户端会丢弃任何 `request_id` 不对应其
  打开操作的业务下行（已 Unwatch、已应答或从未打开）。

| 上行载荷 | 作用 | 回复（每个都带该操作的 `request_id`） | 操作结束于 |
| --- | --- | --- | --- |
| `SubmitCall{device, call, session_epoch, tool_use_id}` | 提交一个 `DeviceCall`。`SubmitCall.device`（1-128 字节）必须指定会话的设备，否则返回 `CODE_UNKNOWN_DEVICE`。`call.call_id` 和 `call.session_id`：1-128 字节的 `[A-Za-z0-9_-]`；`agent_id`：为空或使用同一语法；恰好一个工具。 | 一串 `CallUpdate`：零个或多个非终态更新，然后一个终态更新（除非链路先关闭或操作先被 Unwatch）。 | 在其终态更新时，或在 Unwatch 时。 |
| `CallQuery{call_id}` | 读取调用的当前状态。 | 恰好一个 `CallUpdate`（可能是非终态，例如 `unknown`，或 `rejected NOT_FOUND`）。 | 在该回复时（或 Unwatch 时）。 |
| `CancelCall{call_id}` | 在派发前取消；派发后则记录该意图（以 daemon 的结果为准）。意图按接收顺序记录，因此不会越过同一调用更早的 Submit。 | 恰好一个 `CallUpdate`：在意图被记录之后读取的调用状态（调用可能在此期间已完成）。`cancelled`：在派发前被取消。`dispatched` 或 `unknown`：意图已记录，由 daemon 的结果决定。终态结果（`result`、`lost` 等）：调用已经完成；若它已完成但当前无法读取其结果，则为带原因 `DEVICE_OFFLINE` 的 `unknown`。`rejected NOT_FOUND`：该用户没有此调用；`rejected INVALID`：ID 无效。 | 在该回复时（或 Unwatch 时）。无论哪种情况，意图都会保持记录。 |
| `Attach` | 宣告 1..64 的会话容量、SDK/账号/check 元数据，以及 worker 所支持的每个 agent 的状态（`agents`，至多 16 个，每种一个）；每条连接至多一次，即使经过 Unwatch 也是如此。 | WorkerEvent 流：先是 AgentsWanted（用户对 worker 各 agent 的意愿，完整给出，每个都带用户的安装请求计数 `attempt`；每当它们变化时再次发送；worker 仅在 attempt 更大时重试 FAILED 安装），然后是 ProvidersWanted、Offer、Nudge、LeaseRevoked、ReleaseIdle 和 UpdateMachine（仅在其 Hello 列出了 `machine_update` 的连接上；见“机器更新”），并以仍为该 worker 挂起的所有 Offer 开始。提示（除 UpdateMachine 外的每个事件）是电平触发的，可能重复或合并，且不携带权威状态；UpdateMachine 是一次性命令，只发送一次且从不重复。账号仅被记录。 | Unwatch 或断开连接。 |
| `SessionRequest{session_id, epoch, op}` | 某个[会话操作](leases.zh.md#操作)；类别为 Data，键为 `session/<session_id>`。 | 恰好一个 SessionReply：成功、Fenced 或 Rejected。 | 在该回复时（或 Unwatch 时）。 |
| `AttachmentRequest{session_id, epoch, op}` | 为持有租约的会话执行一个附件操作，键为 `attachment/<session_id>`。 | 恰好一个 AttachmentReply。 | 在该回复或 Unwatch 时。 |
| `ResumeLeases{leases}` | 在同一 worker boot 上、到期前重新附加至多 64 个 (session_id, epoch) 租约，并把每个租约重新绑定到此连接。 | 一个 SessionReply.resumed，每个请求的租约一个结果，成功时带保留的 epoch（以及 `read_only` 或 `deleting`），被 fence 时带当前 epoch。 | 在该回复时（或 Unwatch 时）。 |
| `ListDevices{}` | 列出用户的设备。 | 一个 SessionReply.devices，至多 256 台设备，含 name、online、os、arch、hostname、last_seen_unix_ms。 | 在该回复时（或 Unwatch 时）。 |
| `ReportAgents{agents}` | 替换 worker 报告的 agent 状态（规则同 `Attach.agents`）；每次变化时发送，安装进度至多每秒一次。只有当 worker 报告该会话的 agent 已按目标版本 INSTALLED 且用户仍然需要它时，会话才会被提供给该 worker。 | 一个 SessionReply：ok；字段规则不满足、boot 已被替换，或连接早于 worker 最近一次附加的连接（该连接上的迟到报告比那次 Attach 更旧）时为 `rejected INVALID`。被替换 boot 的 Attach 会关闭链路。 | 在该回复时（或 Unwatch 时）。 |
| `UpdateFailed{update_id, error}` | 报告为 UpdateMachine 的 `update_id` 运行的 `circus update` 失败了（见“机器更新”）。 | 一个 SessionReply：记录成功后为 ok，若并非该机器正在运行的尝试则被忽略；`update_id` 不是 1-128 字节的 `[A-Za-z0-9_-]` 时为 `rejected INVALID`；无法记录时为 `rejected STORE_UNAVAILABLE`。 | 在该回复时（或 Unwatch 时）。 |
| `ProviderReport{session_id, epoch, usage}` | 关于租约提供方的单向遥测（“提供方与启动环境”中的“CLI 报告的内容”）：`request_id` 为 0，不开启操作，也不计入上限。控制面无法使用的报告会被丢弃（以 debug 级别记录）；符合传输限制的报告绝不会关闭链路。 | **无。** | 不是操作。 |
| `ModelsReport` | 针对某个提供方配置的 worker 级模型快照。携带 request_id 0。无效或未授权的报告会被丢弃。 | **无。** | 不是操作。 |
| `GetLaunchEnv{provider_id}` | 在没有租约的情况下读取已安装 agent 的提供方配置。要求当前存在 worker 附加。 | 一个 SessionReply，含 launch_env 或一个拒绝。 | 在该回复时（或 Unwatch 时）。 |
| `CodexProviderReport` | worker 级的 Codex 账号与速率限制观测。携带 request_id 0。 | **无。** | 不是操作。 |
| `CodexAccountUpdate` | 针对已绑定 worker 附加上的当前 Codex 账号操作的质询或结果。携带 request_id 0。 | **无。** | 不是操作。 |
| `Unwatch{}` | 停止投递由 `request_id` 命名的打开操作（通常是 Submit；用在 Query 或 Cancel 上时即放弃回复）。绝不取消调用。未知或已结束的 ID：无操作。 | **无。** 已在途的更新仍可能到达，并会被丢弃。 | 立即。 |

`CallUpdate` 变体：

| 变体 | 终态（`wire.Terminal`） |
| --- | --- |
| `accepted`、`dispatched`（也用于“running”） | 否 |
| `unknown`（已派发，结果未定；例如来自 Query 的原因 `DEVICE_OFFLINE`） | **否**：Submit 流继续；结果仍可能到达 |
| `result`（一个 `DeviceResult`） | 是 |
| `offline`（设备离线，附带用户在线设备的名称） | 是 |
| `lost`（例如原因 `RESULT_UNAVAILABLE`） | 是 |
| 带 `INVALID`、`OVERLOADED`、`CALL_MISMATCH`、`UNKNOWN_DEVICE`、`STORE_UNAVAILABLE`、`DEVICE_SHUTTING_DOWN`、`SESSION_FENCED`、`SESSION_READ_ONLY`、`SESSION_DELETING` 的 `rejected` | 是 |
| 带 `NOT_FOUND` 的 `rejected` | **否**：它只结束其所应答的 Query 或 Cancel（该用户看不到具有此 ID 的调用），且不是调用结果 |
| `cancelled` | 是 |

“终态”是调用的属性。操作在其最后一个回复处结束：
对 Submit 是终态更新，对 Query 或 Cancel 是其唯一回复，
无论其变体是什么。

语义：
- 对同一设备用相同内容重新提交相同的 `call_id` 会附加到现有调用；内容或设备
  不同则产生 `CALL_MISMATCH`。在 worker 链路上，`tool_use_id` 是这一
  标识的一部分；`session_epoch` 不是，因为每次提交都会各自通过
  租约检查（[会话契约](sessions.zh.md#会话处理约定)）。
- **每会话调用上限：** 一个会话至多有 16 个非终态调用和
  至多 1024 个尚未持久化的模型调用。超过任一上限的提交会得到
  `rejected OVERLOADED`：对该次提交是终态，不记录任何内容，
  之后可以再次提交相同的 `call_id`。
- **每连接操作上限：64**（`workerlink.maxOperations`）。每个
  打开的 Submit、Query、Cancel、Attach、SessionRequest、ResumeLeases、ListDevices 和 AttachmentRequest
  都占用一个槽位。Attach 在其整个流期间占用一个槽位；即使
  `max_sessions = 64`，worker 在附加期间也只剩 63 个其他操作槽位。服务器在
  发送操作的最后一个回复*之前*释放槽位，因此客户端可以在该回复到达后立即
  开启新操作。`Unwatch` 在服务器读取它时、读取下一条消息之前释放槽位，
  因此在 `Unwatch` 之后发送的操作总能发现该槽位空闲。超过
  上限的操作会**关闭链路**（而不是被拒绝）；客户端必须统计其
  打开的操作数并保持在上限之内。由于接收方按到达顺序处理消息，
  客户端必须确保 `Unwatch` 在复用其槽位的操作之前到达：它是一个屏障
  （[类别与排序键](transport.zh.md#类别与排序键)），
  单一 FIFO 发送队列即可满足这一点。
- **槽位预留（worker 规则）：** Submit 在其终态更新之前一直占用槽位，
  这可能耗时数分钟。worker 每条连接至多保持 **48** 个调用操作（Submit、Query 和 Cancel
  合计，包括为待发送通知所做的 CallQuery 轮询）打开，并在本地排队其余操作
  （它也 MAY Unwatch 一个长时间运行的 Submit，并用 `CallQuery` 轮询它）。
  剩余 16 个槽位留给 Attach 和 15 个会话操作（SessionRequest、ResumeLeases、ListDevices）；
  否则长时间的调用可能占满所有槽位，transcript 追加会等待超过 SDK 的
  重试预算，会话变为 BROKEN。
- **连接：** 默认每个控制面至多 32 条已认证的 worker 链路连接
  （服务器配置中的 `worker_connections`），每个 Web 用户至多 16 条、每个凭据至多
  4 条。worker 和 `circus call` 都计入这些限制。上限已满时返回 HTTP 503。
  因此，在旧连接仍处于半开状态（直到服务器的
  心跳超时）时重启的 worker 仍能连入，一个繁忙凭据也无法把其他凭据锁在
  外面。
- **服务器侧流控（信息性）：** 更新（包括 Query 和 Cancel 的应答）在服务器中
  等待直到可以发送。解码代价（[解码限制](transport.zh.md#解码限制)）至多 256 KiB 的更新会
  立即发出；更大的更新需要等待所有 worker 连接共享的 4 个发送许可之一
  （`workerlink.pushPermits`）。等待会占用操作的槽位，而 `Unwatch` 仍会立即
  释放它。通常这只会带来延迟；但如果服务器的共享发送池持续饱和
  （慢读取者占着它），大更新可能等待到超过下文所述 15 秒更新缓冲
  停滞，即使该 worker 读取很及时，其连接也会被关闭。路由器侧每个
  持有一个已结算或已发布更新的持有者（包括订阅者和查询等待者）共享同一个
  不可变克隆，并在路由器全局 256 MiB 缓冲更新预算中只计一份。
  每个订阅仍有自己的限制。
  恢复方式照常是重连，然后 `CallQuery`。
- 服务器在以下情况**关闭链路**（中止，不通知，记录原因）：请求 ID 为零或命名了
  一个打开的操作；超过操作上限；一个拒绝会携带空的 `call_id`
  （`call_id` 无效的 Submit，或 `call_id` 为空的 Query 或 Cancel；非空但
  无效的 ID 会得到 `rejected INVALID`）；路由器报告过载或
  存储失败语义不明；一个 Submit 命名了属于另一个用户的 `call_id`；
  服务器的普通发送队列溢出（256 条消息或
  2 × M 字节，`Options.defaults`），但 `session_reply` 会返回
  `ErrBusy` 且 worker 链路在 `sendBusyLimit` 内重试，超时后才关闭；一个调用的
  更新缓冲区溢出（16 个更新、144 MiB，或 15 秒停滞：`calls.Config`
  默认值），原因是 worker 读取太慢，或因为一个大更新等待发送许可
  过久（见上文）；一次发送在 10 秒内一直被共享内存池拒绝
  （`workerlink.sendBusyLimit`）；到达了意外的载荷；或凭据被撤销。
  恢复方式总是：重连，然后 `CallQuery`。关闭连接绝不会取消调用。
- WorkerDownlink 的字段 11 和名称 `job_event` 为保留项；WorkerJobEvent
  已被移除。服务器在此链路上不发送 GoAway。

## 设置上报

持有主会话租约的 worker 通过 SessionRequest 发送 `ReportSettings`。每次上报 `permission_mode`、`speed`、`model` 或 `effort` 中的一项。`applied` 是 worker 尝试应用的选择，`effective` 是实际生效的值，两者都是字符串。顶层可选字段 `reason` 携带最多 512 个 UTF-8 字节的诊断文本。

agent 会话上报或值无效时，控制面返回 `INVALID`。模型 ID 遵循 SendMessage 的规则。替换后的模型必须由租约的 worker 通过该租约的提供方提供。推理强度的两个值都必须适用于该会话的 agent 类型。若会话当前选择已不同于 `applied`，控制面返回 `ok`，会话保持不变。两个值相同时，可以确认权限模式或速度已生效，对模型和推理强度则不做任何处理。生效值与选择不同时，控制面用生效值替换当前选择，记录 `SETTING_CHANGED` 并发布 `SETTINGS`。

Claude Code 在交付输入前切换模型和推理强度。如果 CLI 拒绝切换，另一项切换仍在等待应答而使请求被跳过，或者 SDK 迟迟没有取走上一条输入以致 worker 未能发送请求，原值继续生效。worker 知道原值时就会上报，并在 CLI 给出原因时附上原因。请求发出后若超时，结果暂时未知。如果在接收这条输入的轮次结束或查询关闭之前收到拒绝应答，worker 仍会上报。成功无需上报。若届时仍未收到应答，worker 发布一次 `step` 错误。agent 会话每次切换失败都发布 `step` 错误。Codex 在轮次开始时取得模型和推理强度。详见 [ERROR 和 SETTING_CHANGED](turns.zh.md#worker-事件载荷)。

## worker 链路上的附件

worker 在其已认证链路上，为 `session_id` 和 `epoch` 指定的会话使用
`AttachmentRequest`。控制面检查租约的 worker、boot 和连接，并使用会话的
所有者处理所有元数据和配额。过期的 fence 返回带当前 epoch 的 `Fenced`。
fence 匹配但正在删除的会话返回 `Rejected DELETING`。缺失的条目
和路径（包括其他用户的）返回 `Rejected NOT_FOUND`。

只有主会话能读写本会话的附件。agent 只使用 `PrepareDevice`。列表包含来源、各版本大小和时间、最新版本号和清理时间。`GetItem`、`ListFolder`、`ReadChunk` 和 `DownloadToDevice` 接受 `version`，零表示最新版本。读取时先确定版本，后续分块和设备副本都使用这一版本。已清理的附件仍可列出，读取返回 `INVALID`。`UploadFromDevice.attachment_id` 留空时新建，指定模型附件时追加版本。上传前后均校验扫描指纹，无需审批。

`ListItems` 和 `ListFolder` 按本会话的附件和目录顺序分页。`GetItem`
返回一个条目。`ReadChunk` 在某个字节偏移处读取文件或文件夹条目，并把其
总大小和存储的 SHA-256 随字节一起返回。在 EOF 处或之后，它返回空分块。
一页可能为适配其帧而提前结束。每次 worker 读取都会在请求内打开并释放
自己的对象流。daemon 下载为其传输保留一个游标。

`DownloadToDevice` 和 `UploadFromDevice` 在会话的设备上启动传输。
`ScanDeviceUpload` 和 `PrepareDevice` 是短操作，在同一设备完成检查后才应答。
worker 在每个租约的第一次轮次之前发送一次 `PrepareDevice`。主会话传入 `Lease.setup_script`，即使为空也传，并等待安装或删除完成。agent 和后续附件重试都省略该字段。`Ok.workspace_error` 和 `Ok.setup_error` 分别报告目录和脚本的错误。只有 `Ok.setup_path` 非空时，worker 才在身份提示词里加入运行脚本的命令。
`CancelTransfer` 命名此连接上某次传输的 worker 请求 ID，即使该传输
已经结束也返回 `Ok`。设备错误以 `device_failed` 返回。控制面的拒绝
使用 `Rejected`。

每条消息的附件传输总时限为 120 秒，含重试。每个请求和回复都适配一帧。worker `ReadChunk` 对行内文本和图片每次回复
至多携带 192 KiB。一条 worker 连接可以有四个短操作（包括设备检查和
取消）和两个传输操作在进行中。这些类别有各自的槽位。槽位会一直
占用，直到其回复被写出或链路关闭。处理器在读取循环之外工作，当任一类或
接收预算已满时回复 `LIMIT`。有界的附件发送预留为普通会话
和调用流量留出空间。在下行方向上，当两类都有可处理的工作时，调度器
每八个普通业务帧插入一个附件帧。

## worker 链路上的 agent

`AgentRequest` 使用单独的操作键，每条连接有四个在途槽位。
它使用发起调用的主会话的租约 fence，并在其项目内解析名称。
Create、Send、Stop、Shutdown、List 和 Usage 仅供编排者使用。
来自非编排者的这些请求返回 `CODE_NOT_ALLOWED`，消息为
`This session does not run agents.`。所有主会话都可调用 Read、
Team 和 SendPeer。agent 调用 Read、Team 或 SendPeer 时，控制面在查找目标或投递消息之前就会返回
`CODE_NOT_ALLOWED`，提示
`Only main sessions can use session_read, session_send and team.`

| Agent 操作 | 成功的 AgentReply | 作用域 |
| --- | --- | --- |
| Create | created | 在项目内保留该 agent 名称。 |
| Send、Stop、Shutdown | ok | 调用者自己的 agent。 |
| Read | transcript | 任意项目 agent、调用者自身，或另一个 CLI 未存活的项目主会话。每一页都检查可见性和存活状态。 |
| Usage | usage | 按 agent 种类列出可用模型，以及适用于新调度 agent 的配额窗口。 |
| List | agents | 调用者自己的 agent。 |
| Team | team | 项目的主会话及其繁忙 agent。调用者排在最前。已归档的对端需显式选择加入，正在删除的会话被排除。在 512 KiB 信封或更低的协商限制之内至多 100 个会话。 |
| SendPeer | peer_sent | 项目中的另一个主会话。入队一条普通的 `peer_message` 笔记并报告调度处置结果。 |

只要会话持有当前未过期的租约且既未归档也不在删除中，其 CLI 就处于
存活状态。Create 必须指定主会话设备上已有的目录 `cwd`。相对路径以主会话起始目录为基准。设备离线时返回 `DEVICE_UNAVAILABLE`，路径不存在或不是目录时返回 `CWD_INVALID`，并说明路径和原因。检查通过后，控制面将绝对路径存入 `AgentInfo.path`，创建会话并投递第一条输入，然后应答。Unwatch 释放两个操作槽位。若回复丢失，先用 List 核实再重试。

Claude Code 和 Codex 在启动时检查工作目录，远程会话通过项目上下文检查。目录缺失时，worker 发布 scope 为 `start`、code 为 `cwd_not_directory` 的 `KIND_ERROR`（见 [turns.zh.md](turns.zh.md#worker-事件载荷) 中的 ERROR），在轮次开始前以 ERROR 释放租约。如果是 agent，控制面会在释放事务中写入一条状态为 `start_failed` 的 `agent_stopped` 通知，附上错误文字。即使换了租约，自动重试也不会重发通知。主会话发送新输入或 agent 开始新一轮后，才允许再次通知。保活租约或没有记录错误文字的释放不会触发启动失败通知；scope 为 `step` 的 ERROR（轮次中有一步失败但轮次继续）不会被记为错误文字。
请求和回复可以跨多个帧，直至协商的消息限制，并使用共享发送
预算。

| 上限 | AgentRequest 字段 |
| --- | --- |
| 48 B | Create、Send、Stop、Shutdown、Read 和 SendPeer 中的会话名 |
| 256 KiB | Create 的提示词，以及 Send 或 SendPeer 的文本，各自非空 |
| 4 KiB | Create 的 cwd，必填 |

agent 轮次结束时发布同一条笔记，但被 Shutdown 或带中断的 Send 停止的
轮次除外。实际档位与请求不同时，ENDED 会在 `<status>` 和 `<result>` 之间加入
`<speed>standard (reason)</speed>`，填入实际上报的档位，没有原因时省略括号。空闲的主会话会为该笔记
启动一个轮次。在轮次进行中，它作为普通输入接收该笔记。调度时和
输入投递时的归档状态决定这些笔记是否被扣留。已归档的主会话会用
下一个启动轮次的输入一并取走它们。取消归档也会使被扣留的笔记有资格
启动轮次。主会话至多保留 256 条待处理 agent 笔记，并把更旧的条目
合并成摘要。每个租约都为提示词标识会话和用户，agent 的租约还会标识其
主会话和工作区。`SessionReply.Lease.orchestrator`（14）在会话创建时
固定，启用 agent 工具和说明。`SessionReply.Lease.issues`（15）记录
主会话创建时项目的 Ledger 与 Issue 开关值，启用 issue 工具和说明。
Agent 继承主会话的 `issues`，其 `orchestrator` 始终为 false。

SendPeer 按该顺序拒绝正在删除、已归档或只读的目标，并允许每个目标
至多 31 条待处理或已取用的对端笔记。笔记文本包含发送方的会话名
和当前用户显示名。它可以在低于对端轮次上限的情况下启动轮次，或加入
正在运行的轮次。已归档的目标，或对端轮次数至少为三的目标，会扣留
待处理的对端笔记，等待下一批包含用户输入的消息。已排队的用户输入也算。如果这一批没有足够的空间，笔记可以在后续批次送达。取用用户输入会重置
计数。不含用户输入的一批在会话未运行且至少有一条对端笔记首次
被取用时，会使计数增加一次。

## worker 链路上的 issue

`IssueRequest` 使用调用会话的租约 fence 和项目。项目的 Ledger 与 Issue
开关关闭期间，issue 请求返回 `CODE_ISSUES_OFF`，消息为
`Issues are off for this project.`。此时带 `issue_number` 的
`AgentRequest.Create` 返回 `CODE_NOT_ALLOWED`，消息相同。

创建、接管或接收移交的 issue 都要求主会话拥有 issue 工具。接收方
不符合条件时返回 `CODE_NOT_ALLOWED`，回复指出哪个会话没有 issue 工具。
整个变更都会被拒绝，包括本应随该 issue 一同转移的未关闭后代。

`IssueRequest.Search.queries` 接受 1 到 8 个互不相同的 UTF-8 字符串，每个占 1 到 256 字节。
标题、正文或普通评论经 Unicode 大小写折叠后，只要包含任一关键词就算命中。
空白字符、`%`、`_`、反斜杠和 NUL 均按字面匹配。默认只搜索未关闭的 issue，设置 `include_closed` 可包含已关闭的 issue。

`SearchResult` 最多返回 50 个 issue，每条结果的 `matched` 字段按请求顺序列出命中的原始关键词。
结果依次按命中关键词数、标题是否命中、更新时间和 issue 编号降序排列。
摘要依次检查标题、正文和从早到晚的评论，选取首个命中的文本，从其中最早出现的任意关键词开始截取原文，最多保留 256 字节，在 UTF-8 字符边界结束。
