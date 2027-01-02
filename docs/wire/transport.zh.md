# 链路传输

[English](transport.md) | 中文

## 传输

| | daemon 链路 | worker 链路 |
| --- | --- | --- |
| 路径 | `/v1/link/daemon` | `/v1/link/worker` |
| 凭据角色 | 设备（daemon） | worker |
| 客户端发送 | `DaemonUplink` | `WorkerUplink` |
| 服务端发送 | `DaemonDownlink` | `WorkerDownlink` |
| 服务端连接上限（满时返回 HTTP 503） | 100（`gateway.Config.MaxConnections`，最多 256） | 默认 32（服务器配置中的 `worker_connections`，`workerlink.Config.MaxConnections`），每个 Web 用户至多 16 条、每个凭据至多 4 条（`workerlink.maxPerCredential`） |

**URL。** 凭据文件持有一个基础 `control_plane_url`（不含 userinfo、
查询串或片段）。链路 URL 是在去掉其路径末尾的 `/` 并附加链路路径之后的基础 URL；
`https` 变为 `wss`，`http` 变为 `ws`（`loopback.linkURL`）。例如：`https://cp.example/base` →
`wss://cp.example/base/v1/link/worker`。

**TLS 与明文（客户端规则，`loopback.CheckScheme`、`loopback.Client`）。**
- `https`/`wss`：TLS 1.2 或更高版本。服务器证书对照系统根证书校验，
  或者，在设置了凭据的 CA 文件时，仅对照该文件中的证书校验。
- `http`/`ws`：仅当 URL 主机字面为 `localhost` 或回环 IP 字面量
  （`loopback.Host`），**并且**实际拨号的地址是回环地址（`loopback.Addr`）时才
  允许；否则在写出任何内容之前关闭连接。明文不使用 HTTP 代理。
- 其他任何 scheme 都被拒绝。绝不跟随重定向。

**升级请求。** 对确切的路径执行 `GET`（其他方法：405，其他
路径：404）。纯 RFC 6455 升级：
- 没有定义 WebSocket 子协议。服务器不选择任何子协议，因此客户端
  MUST NOT 提供子协议（许多客户端库在所提供的子协议未被选中时会
  使握手失败）。
- 不启用扩展：服务器不协商 `permessage-deflate`。
- 如果发送了 `Origin` 头，它必须与请求的 `Host` 匹配，否则
  WebSocket 库会应答 403。非浏览器客户端应省略它。

**认证**在升级之前进行（`auth.Admit`）：
`Authorization: Bearer <token>`（scheme 不区分大小写）。令牌是 32 字节的无填充
base64url 编码，共 43 个字符（`auth.TokenLen`、
`auth.TokenBytes`）。

| HTTP 状态 | 含义 |
| --- | --- |
| 401（`WWW-Authenticate: Bearer`） | 令牌缺失、格式错误或未知。daemon 链路上不可用的主体也会返回此状态。 |
| 403 | 凭据已撤销或身份已删除；或者是另一角色的凭据（例如 worker 链路上的 daemon 令牌）。 |
| 503 | 认证存储失败；连接上限已满（worker 链路：总上限或每凭据上限）；服务器正在关闭。 |

worker 链路先认证再检查其上限；daemon 链路先检查其上限。升级之后，
服务器大约每秒重新校验一次凭据（`auth.RecheckPolicy`：间隔 1 秒，检查
超时 5 秒，最大陈旧时间 30 秒）。确定性的撤销会在大约一个间隔加一个
超时之内中止连接；如果检查持续失败（没有确定性答案）达 30 秒，连接也会被
中止。没有带内通知；随后的重连会得到 403。

**帧。** 每条 WebSocket 消息都是**二进制**的，且恰好携带一个序列化的
信封（上述四种消息之一）。文本消息会关闭链路（`WebSocket.ReadMessage`）。
接收方的每消息大小限制在握手期间为 64 KiB（`MaxMetadataBytes`，在
`newWebSocket` 中设置），在 Welcome 之后为 F + 128 字节（`FrameOverhead`，
在 `New` 中设置）；更大的 WebSocket 消息会使读取失败并关闭链路。
WebSocket ping/pong 由 WebSocket 层处理，对本协议不可见。

## 握手

```
client                                   server
  | -- HTTP GET + Bearer, upgrade -------> |   401/403/503 here, no upgrade
  | -- Uplink{hello} --------------------> |   first and only frame before Welcome
  | <------------- Downlink{welcome} ----- |   or Downlink{reject}, then close
  |  ... link (framing to ordering) ...    |
```

客户端恰好发送一个 Hello，并且在读到回答之前不发送其他内容。服务器
恰好读取一帧作为 Hello。双方都不在 Welcome 之前发送业务消息。双方在
Welcome 被写出/读取之后立即启动链路（心跳、分片、来自 Welcome 的
限制）。

**超时。** 服务器把读取 Hello 与写出其回答限制在自升级起的 10 秒内
（`HelloTimeout`）；超时后它关闭连接而不发送 Reject。Go 客户端把
拨号 + 升级 + Hello/Welcome 限制在 10 秒内（`workerclient.Dial` 中的
`HelloTimeout`；daemon 上则为 `link.Options.HandshakeTimeout`，默认 10 秒）。

### Hello（客户端 → 服务端）

| 字段 | daemon 链路 | worker 链路 |
| --- | --- | --- |
| `protocol_version` | MUST 为 1 | MUST 为 1 |
| `boot_id` | MUST 为 1-128 字节；每次进程启动使用新的 UUIDv7，在重连之间保持不变 | worker 进程 MUST 每个进程发送一个新的 UUIDv7（规范的小写形式），并在重连之间保持不变；要从 Attach 或驱动会话，它是必需的。只提交调用而不涉及会话的客户端（call CLI）不发送任何值。其他任何情况，或比 worker 当前 boot 更旧（且该 boot 仍存活，见下文）的 UUIDv7，都是 `CODE_BAD_HELLO` |
| `client_version` | 信息性 | 信息性 |
| `os`、`arch`、`hostname`、`machine_id`、`os_user` | 发送；身份存储的值在每次 Hello 后更新 | 同上 |
| `host_boot_id` | 发送；与活动链路一起保存 | 同上 |
| `features` | 此连接的可选能力 | 此连接的可选能力 |

两种角色都会发送注册时报告的机器事实（`circus join`，
或监听器的 PairResponse）：`machine_id` 是 `circus-machine-id:` 与以 NUL 字节
连接的 OS machine id（或 `CIRCUS_MACHINE_ID`）、`uid=<uid>`、容器内的
`container=<hostname>` 以及设置时的 `instance=<CIRCUS_INSTANCE>` 的十六进制
SHA-256（`internal/machineid`、`worker/src/machine.ts`，带有共享测试
向量）；`host_boot_id` 是 `circus-boot-id:` 与 OS boot id 的十六进制 SHA-256，
不可读时为空；`os_user` 是 OS 用户名，仅用于显示。超出其界限的值
（`machine_id` 255 字节，`os_user` 256，`host_boot_id` 128）会被忽略。它们
都不用于授权。没有 `machine_id` 的链路运行在其身份注册时所处的机器上。
控制面保存每条活动链路的 machine id 和 host boot id：当同一台机器上
该用户的两条活动链路（daemon 或 worker）报告不同的非空 host boot id 时，
该机器处于*重复*状态；仅当 worker 连接在设备的 machine id 上
（设备在线时为其活动链路的 machine id，否则为其身份存储的那个）、机器
未重复，并且在设备在线时两者报告相同的 host boot（空值表示未知，不阻止
匹配）时，worker 才相对于设备是本机的。见[本机模式](sessions.zh.md#本机模式)。
ListDevices 和 ListWorkers 携带 `os_user` 和 `machine_duplicate`。

控制面考虑前 32 个特性名称，并丢弃超出 1–64 字节的 `[a-z0-9_.]` 范围的
条目。未知名称没有效果。daemon 在接受目录查询时声明
`device_query.list_directory`，在接受 git remote 查询时声明
`device_query.git_remote`，在接受会话目录列表和文件预览查询时分别声明
`device_query.list_session_files` 和 `device_query.preview_session_file`，在接受文件名和内容搜索时分别声明
`device_query.search_session_files` 和 `device_query.search_session_file_contents`，在接受 Git 状态和单个文件差异查询时声明
`device_query.session_git`，在运行 `prepare_workspace` 和 `remove_workspace`
设备调用时声明 `device_call.prepare_workspace` 和 `device_call.remove_workspace`
（见“工作区准备”）。
任一角色在作为已安装的用户服务运行（daemon 以 `circus daemon --service` 启动，
worker 由其启动器以 `--service` 启动）并接受 UpdateMachine 时声明
`machine_update`（见“机器更新”）。两条链路以相同方式读取特性。
只有当对端在其当前 Hello 中声明了该特性时，控制面才发送依赖该特性的
消息。

控制面把每个 worker 连接的非空 `boot_id` 记录为该 worker 当前的 boot，
并且，对于仍然是当前的 boot，其每条连接在被服务之前会释放该 worker
在其他 boot 下持有的每个租约（打开的轮次变为已中断，旧连接收到
`LeaseRevoked`）；不是当前 boot 的任何连接都得不到 Offer。boot 先按其
UUIDv7 时间戳排序，再按其剩余字节排序。比当前 boot 更旧的 Hello
（被替换的进程仍在重连）在当前 boot 存活时会以 `CODE_BAD_HELLO` 拒绝，
且不释放任何东西：当前 boot 存活指的是，它与本控制面有连接、它在最近
60 秒内连接过或其最后一条连接在该窗口内关闭过，或它持有尚未到期
的租约。否则，看起来更旧的 boot 会被接受并成为当前 boot
（时间戳来自 worker 的时钟，因此由一个超前的时钟铸造的 boot 在消失
之后无法把后来的 boot 锁在外面）。Reject 对被拒绝的进程是终态。
worker MUST 确保其旧 CLI 进程退出之后新进程才连接。Go 调用客户端
（`internal/workerclient`，由 `circus call` 使用）不发送 boot_id。整个 Hello
信封必须在 64 KiB（`MaxMetadataBytes`）之内解码。

**服务端决策（`AcceptHello`）**，按以下顺序：
1. 帧无法解码，或其载荷不是 `hello` → Reject `CODE_BAD_HELLO`。
2. 链路特定检查失败（daemon：`boot_id` 为空或长于 128 字节；worker：
   `boot_id` 非空且不是规范 UUIDv7，或在该 boot 仍存活时比 worker 当前
   boot 更旧）→ `CODE_BAD_HELLO`。
3. `protocol_version != 1` → `CODE_VERSION_UNSUPPORTED`。
4. 其他情况 → Welcome。

Reject 总是携带 `min_version = max_version = 1` 和一个空的
`message`；随后服务器执行正常的 WebSocket 关闭（1000）。
`CODE_UNAUTHENTICATED` 和 `CODE_REVOKED` 在 schema 中存在但从不发送：
认证失败是 HTTP 状态码（[传输](#传输)）。

### Welcome（服务端 → 客户端）

`FillWelcome` 总是写入显式的非零限制。下面的默认值来自
`Options.defaults`；控制面对两条链路使用相同的选项，
`max_in_flight_messages` 除外（`controlplane/links.go`；M 和心跳值可配置，
F 不可配置）。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `principal_id` | | 已认证凭据的设备 ID 或 worker ID。 |
| `instance_id` | | 控制面实例；信息性。 |
| `heartbeat_interval_ms` | 5000 | Heartbeat 的发送周期，双向。 |
| `heartbeat_timeout_ms` | 15000 | 不活动限制，双向。必须大于间隔。 |
| `max_message_bytes`（M） | 67108864 = 64 MiB（`DefaultMaxMessageBytes`） | 序列化逻辑信封的最大值，双向。 |
| `max_fragment_bytes`（F） | 262144 = 256 KiB（`DefaultMaxFragmentBytes`） | 未分片信封的最大值，也是 `Fragment.data` 的最大值。F ≤ M。 |
| `negotiated_version` | 1 | |
| `server_time_unix_ms` | 服务器时钟 | 见下文。 |
| `max_in_flight_messages` | daemon 链路上为 2，worker 链路上为 1（`workerlink.New`）；允许 1..2 | 每个方向上部分传输的分片消息的最大数量。 |
| `max_in_flight_bytes` | 2 × M | 每个方向上部分传输的分片消息的 `total_size` 之和的最大值。 |

为零的限制字段在兼容性上按其默认值读取（`OptionsFromWelcome`）；
Go 服务器绝不发送零。

`server_time_unix_ms` 在 **daemon 链路上是规范性的**：它是控制面写出
Welcome 时的时钟，与 `DispatchCall.dispatched_at_unix_ms` 使用同一时钟。
daemon 在收到 Welcome 时把它锚定到自己的单调时钟，并按
`(now_mono − welcome_mono) + (server_time_unix_ms − dispatched_at_unix_ms)`
计算某次派发的年龄（`link.dispatchAge`）；`server_time_unix_ms <= 0` 的
Welcome 不可用（daemon 会丢弃连接并重试）。在 worker 链路上该字段会
设置，但**仅作信息**；客户端不得依赖它。

**客户端检查**（`DialHello`、`OptionsFromWelcome`）：
- 回答是 Welcome 或 Reject；其他任何内容都是错误。
- `negotiated_version == 1`。
- `principal_id` 等于凭据中存储的主体 ID。
- `max_message_bytes` ≤ 客户端自己的消息上限（默认 64 MiB）。
- 限制构成有效集合：F > 0，F ≤ M，`max_in_flight_bytes` > 0，
  `max_in_flight_messages` 在 1..2，interval > 0，timeout > interval。
- 仅 daemon：`server_time_unix_ms > 0`。

实际上没有版本范围协商：双方唯一的版本都是 1。

**失败类别**（Go daemon 客户端的参考行为，
`link.Client.connect`/`Run`；Go worker 客户端从不重连，并把每个失败
返回给其调用者）：

| 失败 | 类别 |
| --- | --- |
| HTTP 401 或 403 | 终态：修复或替换凭据 |
| 任何 Reject | 终态 |
| Welcome 中的版本、主体或消息限制不匹配（`ErrIncompatible`） | 终态 |
| HTTP 503、其他 HTTP 状态、网络/TLS 错误、超时、无效限制集、缺少服务器时间、任何后续链路错误 | 可重试 |

重试退避（daemon）：在 [base/2, base] 内等抖动，base 从
500 毫秒倍增到 30 秒，在持续 60 秒的连接之后重置。GoAway 的
`reconnect_after_ms` 非零时会替换抖动后的延迟，但会被提高到至少
base/2。

## 分帧

### 信封

每个信封都有单一的 `oneof payload`。

| 信封 | 载荷字段（编号） |
| --- | --- |
| `DaemonUplink` | hello 1, heartbeat 2, fragment 3, call_ack 10, result 11, call_status 12, job_event 13, job_snapshot 14, device_query_result 15, update_failed 16, attachment_transfer_request 17, attachment_transfer_result 18, raw_file_result 19, scan_native_memory_result 20, codex_tunnel_open_result 21, codex_tunnel_data 22, codex_tunnel_ack 23, codex_tunnel_close 24, terminal_report 25, terminal_result 26, terminal_state 27, terminal_frame 28, terminal_exit 29, call_output 30 |
| `DaemonDownlink` | welcome 1, reject 2, heartbeat 3, fragment 4, go_away 5, dispatch_call 10, cancel_call 11, call_query 12, list_jobs 13, stop_session_jobs 14, device_query 15, update_machine 16, attachment_transfer 17, cancel_attachment_transfer 18, attachment_transfer_reply 19, raw_file 20, scan_native_memory 21, open_codex_tunnel 22, codex_tunnel_data 23, codex_tunnel_ack 24, codex_tunnel_close 25, codex_tunnel_suspended 26, codex_tunnel_credit 27, terminal_open 28, terminal_stop 29, terminal_input 30, terminal_resize 31, terminal_watch 32, terminal_unwatch 33, terminal_consumed 34, terminal_forget_exit 35, call_output_wanted 36, terminal_check 37, cancel_device_query 38 |
| `WorkerUplink` | hello 1, heartbeat 2, fragment 3, submit_call 10, cancel_call 11, call_query 12, unwatch 13, attach 14, session 15, resume_leases 16, list_devices 17, report_agents 18, update_failed 19, provider_report 21, attachment 22, agent 23, issue 24, codex_provider_report 25, get_launch_env 26, codex_account_update 27, codex_tunnel_open 28, codex_tunnel_data 29, codex_tunnel_ack 30, codex_tunnel_close 31, models_report 32 |
| `WorkerDownlink` | welcome 1, reject 2, heartbeat 3, fragment 4, call_update 10, session_reply 12, worker_event 13, attachment_reply 14, agent_reply 15, issue_reply 16, codex_account_command 17, codex_tunnel_open_result 18, codex_tunnel_data 19, codex_tunnel_ack 21, codex_tunnel_close 22, codex_tunnel_suspended 23, codex_tunnel_credit 24（11 和 `job_event` 为保留项） |

`raw_file`/`raw_file_result` 和 `scan_native_memory`/`scan_native_memory_result`
是 daemon 链路的[直接文件指令](daemon-link.zh.md#daemon-链路上的直接文件指令)：
一条指令对应一个结果，按请求 ID 匹配。`issue`/`issue_reply` 是 worker
所持会话的一次 [issue 操作](worker-link.zh.md#worker-链路上的-issue)。

两个 worker 信封还在 oneof 旁边带有 `uint64 request_id = 20`
（[Worker 链路操作](worker-link.zh.md#worker-链路操作)）。在 hello、welcome、reject、heartbeat 和
fragment 帧上它为 0（不存在）。单向的 provider_report、models_report、
codex_provider_report 和 codex_account_update 上行，以及未经请求的 codex_account_command
下行，也携带 0。worker 级的 get_launch_env 会以非零 request_id 开启
一个操作。`CodexTunnelOpen` 及其匹配的 `CodexTunnelOpenResult` 使用非零
请求 ID。之后的隧道消息携带请求 ID 0，并通过隧道的 UUID 标识它。

收到的信封 MUST 恰好包含其 `payload` oneof 的一个字段，编码为
长度定界字段（`scan`）。其他已知字段（`request_id`）及其旁边的未知
字段被此检查忽略，但其唯一载荷是接收方不认识的字段编号的信封会被
拒绝（“missing envelope payload”），因此新增载荷类型对较旧的对端是
破坏性变更。

`hello`/`welcome`/`reject` 只在握手中有效。在 Welcome 之后它们成为
意外的业务消息：worker 链路服务器和 Go daemon 客户端会关闭链路；
daemon 链路服务器会忽略它们。`heartbeat` 和 `fragment` 属于传输层，
从不会投递给应用。

### 类别与排序键

发送方对每条消息分类（`classify`）。类别和键是本地调度
元数据；关于它们的内容都不会出现在线上。

| 载荷 | 类别 | 排序键 |
| --- | --- | --- |
| heartbeat、go_away、call_ack | Control | 无 |
| list_jobs、stop_session_jobs、unwatch、attach、resume_leases | Barrier | 无 |
| dispatch_call、submit_call、cancel_call、call_query、call_update、call_output、call_output_wanted | Data | `call/<call_id>` |
| device_query、device_query_result、cancel_device_query | Data | 对有效 ID 为 `device_query/<request_id>` |
| job_event（daemon 上行） | Data | 整个 boot 共用一个键 |
| session（worker 上行） | Data | `session/<session_id>` |
| agent（worker 上行） | Data | `agent/<session_id>` |
| issue（worker 上行） | Data | `issue/<session_id>` |
| attachment（worker 上行） | Data | `attachment/<session_id>` |
| attachment_transfer、cancel_attachment_transfer、attachment_transfer_request、attachment_transfer_result | Data | `attachment/<transfer_id>` |
| attachment_transfer_reply | Data | 由请求解析得到的 `attachment/<transfer_id>` |
| models_report、codex_provider_report、codex_account_update、codex_account_command | Data | 对有效 ID 为 `provider/<provider_id>` |
| terminal_frame | Tunnel | `terminal/<terminal_id>` |
| 其余 terminal_* 消息 | Data | `terminal/control` |
| open_codex_tunnel、codex_tunnel_* | Tunnel | `codex_tunnel/<tunnel_id>` |
| list_devices、report_agents、get_launch_env、session_reply、attachment_reply、agent_reply、issue_reply、raw_file、raw_file_result、scan_native_memory、scan_native_memory_result、worker_event、update_machine、update_failed、provider_report | Data | 无 |
| result、call_status、job_snapshot（以及 hello、welcome、reject） | Data | 无 |

与类别无关，如果消息的序列化信封 ≤ F 字节，它就是**小**的（作为
一帧发送），否则就是**大**的（作为分片发送）。普通消息和控制消息
有三种服务类别：控制、小业务（Data/Barrier ≤ F）、大（任何 > F 的内容，
包括一个大的控制消息，例如超大的 `call_ack`）。

隧道信封使用一个物理帧并绕过普通屏障。发送方在就绪的隧道键之间
轮转，并在两者都有工作时，每八个普通帧之后给隧道流量一帧。
大控制消息的分片计入该份额。心跳和短的紧急控制消息保持
优先。在一个绑定内，Ack 或 Credit 可以越过同一键上排队的
Data。

终端输出参与隧道轮转，共享每条链路的队列和数据预留上限。最多排队 144 帧，Codex 隧道关闭和打开结果的专用名额另计，数据预留最多 32 MiB。发送端按每帧编码大小加 128 字节计费，接收端计入普通解码和接收预算。终端指令和状态使用独立的普通排序键。终端退出事件等待该终端已排队的输出先发出。

发送方执行的规则（`blocked`）：
- 具有相同非空键的消息按入队顺序写出，后一条在前一条完全写出之前
  不会开始。
- Barrier 会等待更早的普通 Data/Barrier 消息完成。
  更晚的 Data/Barrier 消息会等待该屏障。排队的附件帧可以为普通
  业务流量的屏障让出位置。
- Control 消息绝不会被键或屏障阻挡。
- 没有键的消息相对于其他任何消息都没有顺序。

### 分片

大于 F 的逻辑信封只序列化一次，并被切成恰好 F 字节的分块（最后一块
更短）。每个分块作为自己的帧传输：一个同方向的信封，其载荷为
`fragment`：

| `Fragment` 字段 | 规则 |
| --- | --- |
| `message_id`（1） | 非零。在消息的第一个分片被写出时分配；严格大于该方向上之前的所有 `message_id`。Go 发送方使用 1、2、3……；接收方只要求“大于之前所有值”。 |
| `index`（2） | 第一个分片为 0，之后每次 +1 且不留空隙。 |
| `last`（3） | 恰好在完成 `total_size` 的那个分片上为真。 |
| `total_size`（4） | 在 index 0 上：完整信封大小，1..M。在每个更晚的分片上：0。 |
| `data`（5） | 1..F 字节，且绝不越过 `total_size`。 |

重组后的字节被解码为同一类型的信封；它本身 MUST NOT 是
`fragment`。proto3 省略零值，因此 `index` 0、`last` 为 false 和
`total_size` 0 在线上不存在。对一个 614426 字节的 `WorkerUplink`，F = 256 KiB，
观察到的 Go 帧（`1a` = 字段 3，LEN）：

```
index 0: 1a 8a8010 | 08 01 | 20 9ac025 | 2a 808010 <262144 bytes>   (no index, no last)
index 1: 1a 888010 | 08 01 | 10 01     | 2a 808010 <262144 bytes>
index 2: 1a a4c005 | 08 01 | 10 02 | 18 01 | 2a 9ac005 <90138 bytes>
```

`WorkerDownlink`/`DaemonDownlink` 使用字段 4（`22`）。分片分帧在最极端
varint 下至多花费 38 字节，完全在 128 字节的余量（`FrameOverhead`）之内。

**发送方规则**（`Link.send`、`canStart`）：
- 信封 ≤ F → 一帧；> F → 分片；> M → 不可发送。
- 大于 `max_in_flight_bytes` 的分片消息不可发送。
- 仅当部分写出的分片消息少于
  `min(2, max_in_flight_messages)` 个，且它们的 `total_size` 之和加上
  新消息 ≤ `max_in_flight_bytes` 时，才可以开始一个新的分片消息。消息
  在其 `last` 分片被写出之后不再计数。

**接收方规则**（`reassembler.add`；每次违规都会关闭链路）：
- `message_id` 为 0、`data` 为空或 `data` > F。
- 未知 `message_id` 的分片必须 index 为 0，`message_id`
  大于之前所有值，且 `total_size` 在 1..M。
- 在已有 `max_in_flight_messages` 条消息处于部分状态时开始一条消息，
  或当部分 `total_size` 值之和会超过
  `max_in_flight_bytes` 时。
- 续片上出现 `total_size`；错误的 `index`；数据超出 `total_size`；
  `last` 未恰好在完成的分片上设置。
- 大于 F 的未分片（非 `fragment`）帧。
- 重组后的信封本身是 `fragment`，或未通过[解码限制](#解码限制)。
- 重组空闲超时：部分消息在接收方的分片超时时间内没有收到任何
  分片。这是本地设置，不参与协商
  （`Options.FragmentTimeout`，默认 = 心跳超时，15 秒）。定时器随该消息的
  每个分片重新开始，因此其他流量不会让停滞的消息保持存活。
- 在任何消息处于部分状态时流结束（即使是干净关闭）。

小于 F 的消息若以分片形式到达也会被接受。不同消息的帧、
未分片消息和心跳可以到达于某条消息的分片之间。

### GoAway 与有序关闭

**GoAway** 只存在于 `DaemonDownlink` 中。daemon 链路服务器用
`REASON_SUPERSEDED`（同一设备有更新的连接注册）
或 `REASON_SHUTTING_DOWN` 发送它，目前总是携带 `reconnect_after_ms = 0`
（`gateway.requestClose`）。它是 Control 消息，因此可能先于更早排队
的业务消息到达。随后服务器停止接受新的发送，冲刷已排队的内容
（包括任何部分分片消息的剩余部分），并以 1000 关闭 WebSocket，这些
操作都以心跳超时为界；超过之后它就中止。Go daemon 在收到 GoAway 时
停止处理已接收的消息，冲刷自己的队列，以 1000 关闭，并在
[握手](#握手)所述的延迟之后重连。worker 链路没有 GoAway：
worker 链路的关闭和撤销会中止连接。

**有序关闭**（`Link.Shutdown`）：停止接受发送，停止发送
心跳，写出每个排队帧，然后以状态 1000 关闭 WebSocket。接收方把在
一个完整帧之后、没有部分消息时到达的 1000 关闭（或 EOF）视为
优雅关闭，并仍投递已收到的一切。任何其他关闭状态、TCP 重置，或
带有部分消息的关闭都是错误。在每次错误时，Go 侧在不发送关闭帧的情况
下中止 TCP 连接，因此对端看到异常关闭（1006）。

## 活性

- **心跳。** 每一方每隔 `heartbeat_interval_ms` 发送 `Heartbeat{seq, sent_unix_ms}`，
  无论是否有其他流量。`seq` 从 1 开始并每次加 1；两个字段都是诊断性的，
  接收方会忽略。心跳属于 Control；Go 发送方至多保留一个未发送的心跳
  排队，且在关闭开始后不再发送。
- **活动。** 任何收到的帧都算：心跳、分片或其他信封。WebSocket
  ping 不算。
- **超时。** `heartbeat_timeout_ms` 内没有帧会关闭链路。Go
  定时器每隔 `min(heartbeat interval, fragment timeout)` 运行（默认 5 秒），因此在默认值下
  检测需要 15-20 秒。
- **吞吐。** 活性按完整帧计算：即使两条大消息共享链路，也必须在
  心跳超时之内到达一个分片帧。请按超过 2 × F / 超时的可用带宽来规划
  （默认值下约 35 KiB/s），再加上控制和小流量；在较慢的链路上使用更小的
  F。
- **消费停滞（本地）。** 当 Go 读取者有帧但没有空间接收（其消费者
  没有排空，或共享内存池已满）时，它停止读取。不活动截止时间和分片
  截止时间在它等待时暂停，之后恢复（按暂停时长平移）；等待以
  `MaxConsumerStall` 为上限（默认 = 心跳超时，15 秒），超过后链路关闭
  （`ErrConsumerStalled`/`ErrBudgetExhausted`）。从对端来看，Go 端可能
  会停止读取长达该时长，而其写入方仍在发送心跳。因此，对端必须只根据
  它收到的帧来判断活性，而不是根据自己写入是否取得进展。对端 MAY 对
  自己的读取者应用相同的暂停规则。

链路在以下情况关闭：心跳超时、重组超时、任何协议
违规（[分帧](#分帧)与[解码限制](#解码限制)）、消费停滞、发送方自己的队列
溢出（`ErrQueueFull`；Go 默认 256 条消息或 2 × M 字节，本地）、凭据重新校验
失败、GoAway/关闭，或 [Worker 链路操作](worker-link.zh.md#worker-链路操作)中列出的
应用级失败。普通发送队列已满时，`session_reply` 会返回
`ErrBusy`。worker 链路在 `sendBusyLimit`（10 秒）内重试该回复，
若截止时间到期则关闭链路。

在 daemon 链路上，队列已满时，发送 `call_output_wanted` 会返回 `ErrBusy`。控制面在下次定期扫描时重试最新的订阅状态。如果发送器正忙、快照需要分片，或入队后消息数或字节数将超过队列容量的一半，daemon 发送 `call_output` 也会收到 `ErrBusy`。daemon 会跳过这次快照，在下次轮询时重新采样。这两种拒绝都不会关闭链路。

## 解码限制

接收方在解码之前检查 protobuf 线结构（`scan`、
`scanMessage`）。每次违规都是**关闭链路**的协议错误；
没有帧会被静默丢弃。Go 发送方在排队之前对自己的消息运行相同的
扫描，并在本地拒绝它（`ErrTooLarge`）而不关闭；其他发送方 MUST NOT
发送扫描会拒绝的内容。

**按载荷的大小限制**（`payloadLimit`；按整个信封度量）：

| 载荷 | 最大信封字节数 |
| --- | --- |
| dispatch_call、submit_call、result、call_status、call_ack、call_update、session、session_reply、agent、agent_reply、issue、issue_reply、raw_file、raw_file_result、scan_native_memory、scan_native_memory_result | M |
| attachment、attachment_reply、attachment_transfer、cancel_attachment_transfer、attachment_transfer_request、attachment_transfer_reply、attachment_transfer_result | min(F, 256 KiB)，始终不分片 |
| job_snapshot | 8 MiB（`MaxSnapshotBytes`） |
| device_query_result | 4 MiB（`MaxDirectoryResultBytes`） |
| fragment | F + 128（`FrameOverhead`） |
| terminal_frame | min(F, 32 KiB + 256) |
| terminal_input | 64 KiB + 128 |
| terminal_report | 8 MiB |
| codex_tunnel_data | min(F, 192 KiB + 128)（`CodexTunnelDataEnvelope`） |
| open_codex_tunnel 及其他 codex_tunnel_* 载荷 | min(F, 8 KiB)（`CodexTunnelControlBytes`） |
| 表中未列出的其他载荷 | 64 KiB（`MaxMetadataBytes`） |

更多大小规则：
- call_status、call_ack、call_update：信封大小减去所有内嵌
  `DeviceResult` 消息的编码大小 ≤ 64 KiB；只有结果输出可以
  很大。
- 树中任何位置的每个 `JobEvent` 消息（包括
  `JobSnapshot.jobs`）编码后 ≤ 64 KiB。
- 除 AppendTranscript 和 PublishEvents 外的 `session` 信封 ≤ 64 KiB
  （`MaxMetadataBytes`）。此限制先于下面的重复字段上限生效：那些上限
  是永远无法在一个请求中同时达到的上界，因此 worker 会把较大的标记
  集拆分到多个请求中（[Worker 链路操作](worker-link.zh.md#worker-链路操作)）。
- AppendTranscript 批次包含 ≤ 8 MiB 的编码 `entries` 字段
  （`MaxTranscriptBatchBytes`），或者恰好一个更大的条目，它与信封一起
  适配 M。
- TypeScript worker 对单个上行请求应用 `min(M, 32 MiB)` 的本地发送
  预算，其中为可能的 Unwatch 预留 16 字节。超过此预算的请求
  （包括超大的单条记录）在本地失败。
- 未分片帧 ≤ F；重组后的信封 ≤ M（[分片](#分片)）。

**结构限制**（按信封，在整个树上计数）：

| 限制 | 值 |
| --- | --- |
| 消息嵌套深度，含信封 | 32（`scanMessage`、`RecursionLimit`） |
| 消息节点数（信封计为一个） | 8192（`MaxDecodeNodes`） |
| 字段出现次数：每一层的每个 tag，包括未知字段；每个 packed 元素单独计数 | 65536（`MaxDecodeFields`） |
| `TerminalReport.live` | 4094 |
| `TerminalReport.exited` | 8190 |
| `CheckTerminalBusyRequest.terminal_ids` | 8 |
| `TerminalResult.busy_terminal_ids` | 8 |
| `JobSnapshot.jobs` 元素 | 4096（`MaxSnapshotJobs`） |
| `ListDirectoryResult.entries` 元素 | 1000（`MaxDirectoryEntries`） |
| `ListSessionFilesResponse.entries` 元素 | 5000（`MaxSessionFileEntries`） |
| `SessionGitStatus.conflicts`、`SessionGitStatus.staged`、`SessionGitStatus.unstaged` | 每组 5000，整个结果合计最多 5000 |
| `GetSessionGitDiffResponse.hunks` | 每条消息 8186 |
| `SearchSessionFilesResponse.paths` | 200 |
| `SearchSessionFileContentsResponse.files` | 200 |
| `SessionFileContentMatches.lines` | 2000 |
| `SessionFileLineMatch.ranges` | 8187 |
| `SessionFileEntry.link_target` | 每条 4096 字节（`MaxSessionLinkTargetBytes`），按排序后的顺序每份列表合计 2 MiB（`MaxSessionListingLinkBytes`）。超过剩余额度的文本留空。 |
| `ScanNativeMemoryResult.Scan.files`、`ScanNativeMemoryResult.Scan.skipped` | 各 200，应用层合计 200 |
| `AttachmentTransferRequest.DeclareFiles.files` | 1000 |
| `IssueRequest.Create.depends_on`、`IssueRequest.Update.add_depends_on`、`IssueRequest.Update.remove_depends_on`、`IssueRequest.Comments.comment_ids`、`IssueRequest.Search.queries` | 各 65534，受信封字段预算约束。issue 处理器执行更小的操作限制并返回拒绝。 |
| `Issue.depends_on`、`IssueReply.ReadResult.dependencies`、`IssueReply.BriefResult.Entry.open_dependencies` | 每个 issue 各 64 |
| `IssueReply.ReadResult.children` | 1000 |
| `IssueReply.ReadResult.participants` | 8189，受信封节点预算约束 |
| `IssueReply.ReadResult.comments`、`IssueReply.UpdatesResult.Entry.comments` | 每个 issue 各 8188，受信封节点预算约束 |
| `IssueReply.CommentsResult.comments`、`IssueReply.SearchResult.hits` | 各 50 |
| `IssueReply.SearchResult.Hit.matched` | 每条结果 8 个 |
| `IssueReply.UpdatesResult.issues`、`IssueReply.BriefResult.issues` | 各 8189，受信封节点预算约束 |
| `IssueReply.BriefResult.Entry.participants` | 每个条目 8188，受信封节点预算约束 |
| `AgentReply.Agents.agents` | 1000 |
| `AgentReply.Team.sessions` | 100 |
| `AgentReply.Team.Entry.busy_agents` | 每个会话 8 |
| `AgentReply.Team.BusyAgent.issue_numbers` | 每个 agent 16 |
| `IssueReply.BriefResult.unowned_issues` | 50 |
| `AgentRequest.Usage.agents` | 65534 个 packed 枚举，受信封字段预算约束；处理器拒绝重复项或不支持的种类 |
| `AgentReply.Usage.entries` | 128 |
| `AgentReply.Usage.Entry.windows`、`AgentReply.Usage.Entry.efforts`、`AgentReply.Usage.Entry.speeds` | 每个模型 16 个 windows、8 个 efforts 和 2 个 speeds |
| `SessionReply.Inputs.Input.attachments` | 320 |
| `LibraryItem.versions` | 8000 |
| `AttachmentReply.Items.items`、`AttachmentReply.Entries.entries`、`ListFolderEntriesResponse.entries` | 分别为 100、200 和 200 |
| `ToolOutput.content` 元素 | 128 |
| `ProjectContextResult.files` | 8185（8192 个节点减去带环境和输出的重放确认中的七个节点）。`git` 和 `memory_index` 存在时各多预留一个节点。 |
| `BashRequest.working_dirs` 元素 | 256 |
| `CallUpdate.DeviceOffline.online_devices` 元素 | 256 |
| `WorkerEvent.Nudge.reasons` | 6，非 packed 枚举 |
| `GetSessionState.sections` | 7，非 packed 枚举 |
| `Attach.agents`、`ReportAgents.agents`、`WorkerEvent.AgentsWanted.agents` | 各 16 |
| `PatchSessionState.cwds`、`SessionState.cwds` | 各 256 |
| `PatchSessionState.files`、`SessionState.files` | 各 4096 |
| `AppendTranscript.entries`、`SessionReply.TranscriptPage.entries` | 各 8189（8192 个节点减去三个包含消息）；主要受字节约束 |
| `ReportTurn.approval_input_ids`、`ReportTurn.deferred_input_ids`、`ReportTurn.Persisted.input_ids`、`SessionReply.Inputs.inputs` | 各 32 |
| `ReportTurn.Persisted.call_ids`、`ReportTurn.Persisted.jobs` | 各 1024 |
| `ReportTurn.Persisted.late_call_ids`、`PatchSessionState.awaiting_call_ids` | 各 16 |
| `PatchSessionState.returned_call_ids`、`PatchSessionState.handed_jobs` | 各 1024 |
| `PatchSessionState.bgtasks_started`、`PatchSessionState.bgtasks_ended` | 各 64 |
| `SessionState.jobs` | 1024 |
| `SessionState.calls`、`Recovery.calls` | 各 1040（1024 个未持久化，加上 16 个尚有通知待发） |
| `SessionState.grants` | 32 |
| `Recovery.lost_bgtasks`、`SessionState.bgtask_stop_ids` | 各 64 |
| `PublishEvents.events` | 128 |
| `ResumeLeases.leases`、`SessionReply.Resumed.leases` | 各 64 |
| `SessionReply.TranscriptKeys.subpaths` | 1024 |
| `SessionReply.Devices.devices` | 256 |
| `SessionReply.LaunchEnv.env` | 72 |
| `ProviderUsage.windows` | 每个报告或提供方条目 16 |
| `CodexTunnelOpen.artifacts` | 结构性解码器 64，打开校验时 4 |
| `WorkerEvent.ProvidersWanted.providers` | 33 |
| `ModelsReport.models` | 32，由报告处理器检查 |
| `OfferedModel.supported_efforts`、`OfferedModel.supported_speeds` | 每个模型最多 8 个推理强度和 2 个额外速度档 |
| `PrepareLedgerRequest.files`、`CollectLedgerRequest.known`、`CollectLedgerResult.changes`、`CollectLedgerResult.reverted`、`RebaseLedgerRequest.edits`、`RebaseLedgerRequest.known` | 各 4096（`MaxLedgerSnapshotFiles`） |
| `CollectLedgerResult.problems` | 1024 |

`SessionConfig.cwd` 是固定的会话启动目录。之后 worker 的工作目录记录不会改变该路径，
也不会改变解析相对路径 `AgentRequest.Create.cwd` 时使用的基准目录。

用户侧 RPC 的响应上限登记在同一张表中：
`ListSessionsResponse.sessions` ≤ 1000，`ListApprovalsResponse.approvals` ≤ 32。
这些 RPC 不经过链路解码器。上述结构限制
仍适用于一个链路信封中任意字段的组合，即使各个重复字段仍低于其
上限。

重复字段上限（`repeatedLimits`）通常统计信封中该字段的所有
元素。agent 用量回复为每个模型条目分别统计 windows 和 efforts。
issue 信息流为每个条目分别统计 comments、open dependencies 和 participants。
作为消息类型复用的字段在任何出现处都保持其
上限：`PatchSessionState.persisted` 使用
`ReportTurn.Persisted.*` 的上限。同样会被拒绝的还有：任何位置的
分组（线类型 3/4）、除 `AgentRequest.Usage.agents` 过滤器之外重复枚举的
packed 编码、字段编号 0、
截断或格式错误的字段、已知消息类型字段未按长度定界编码、信封中有多个
载荷、`SessionRequest` 中有多个 `op` 字段（即使重复的是同一个 op），以及
protobuf 解码器拒绝的任何内容，特别是
**`string` 字段中的无效 UTF-8**。

**解码代价**（`decodedCost`）：
`2 × encoded_bytes + 256 × nodes + 64 × fields + 4096`。Go 接收方
在解码之前把该估算计入其本地接收内存；在具有共享
预算的链路上，代价加上长度适配 64 KiB（`LinkReserveBytes`）的未分片帧
使用每链路预留，而不是共享池。Codex 隧道流量使用活性预留之外的
共享池。附件请求不等待地尝试共享池，在无空间时
收到 LIMIT。此计账是 Go 本地的。其他
实现可以用不同方式约束其内存。

## 对端观察到的排序

接收方在消息的最后一个帧到达时投递该消息，因此
投递顺序是消息在线上*完成*的顺序。
WebSocket 在每个方向上保持帧的 FIFO。

对端可以依赖：
- **按键 FIFO：** 具有相同排序键的消息按发送
  顺序到达（例如同一调用的所有 `CallUpdate`；同一调用的 `SubmitCall` 在其更晚的
  `CancelCall`/`CallQuery` 之前；同一 boot 的 job 事件，它们还携带递增的
  `seq`）。
- **屏障：** `ListJobs`/`StopSessionJobs`/`Unwatch`/`Attach`/`ResumeLeases` 在它们之前发送的每条
  普通 Data/Barrier 消息之后到达。更晚的 Data/Barrier 消息
  会等待它们。更早的附件帧可以让位给 daemon 链路的屏障。
  Codex 隧道信封在两个方向上都绕过普通屏障。
- **交错：** 小消息和其他消息的分片可以到达于
  一条大消息的分片之间。

对端不得假设：
- 具有不同键或没有键的消息之间的任何顺序（一个
  `DeviceResult` 可能先于其 `CallAck` 到达；调用 B 的小 `CallUpdate`
  可能先于先发送的调用 A 的大 `CallUpdate` 到达）；
- Control 消息（心跳、GoAway、`CallAck`）相对于业务消息
  保持其位置。它们会先于排队的业务发送；
- 心跳恰好每隔一个间隔到达（一个心跳可能等待在一个正在写出的
  分片之后）；
- 连续的 `message_id`，或者只有大于 F 的消息才会
  分片。
