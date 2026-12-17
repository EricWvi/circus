# 一致性

[English](conformance.md) | 中文

## 最小实现子集

worker 链路服务器在 Welcome 中发送 **`max_in_flight_messages = 1`**
（`workerlink.New`；daemon 链路保持为 2）。依赖此子集的 worker MUST 将
`max_in_flight_messages` 不为 1 的 Welcome 视为不兼容（终止性），与消息上限不匹配完全相同。
（Go worker 客户端接受任何有效值。）

**为什么这是合规的。** Welcome 的限制双向生效（[握手](transport.zh.md#握手)），Go 链路
将其应用于其发送方（`canStart`：至多 `min(2, max_in_flight_messages)` 个部分消息）以及其
接收方（`reassembler.add`：第二个部分消息是协议错误）。值为 1 时：
- 服务器绝不会在前一条消息的 `last` 分片写出之前启动一条分片消息，而 WebSocket 保持帧的
  顺序，因此 worker 绝不会同时看到两个部分消息；一个重组缓冲区就足够；
- worker 不得在完成第一条分片消息之前启动第二条，单个 FIFO 队列即可保证这一点；在途消息
  少于允许数量总是合规的，因为这些限制是最大值。

**合规的最小 worker 需要：**
1. **传输与握手**（[传输](transport.zh.md#传输)和[握手](transport.zh.md#握手)）：
   TLS/环回规则、Bearer 头、无子协议、仅二进制帧、Hello 带 `protocol_version = 1` 和一个
   全新的 UUIDv7 进程 boot_id（跨重连保留）、Welcome 检查以及上述在途检查。
2. **接收：** 对每个帧，解码 envelope 并检查帧限制；如果它是 `fragment`，将其送入**单个
   重组缓冲区**（[分片](transport.zh.md#分片)的所有检查，在途计数为 1：在有消息处于
   部分状态时收到第一个分片会关闭链路）；否则立即投递它，即使有消息处于部分状态。记录活动
   之后忽略心跳。对部分消息运行每消息空闲定时器（使用 `heartbeat_timeout_ms` 作为分片
   超时）。
3. **发送：** 一个已序列化 envelope 的 FIFO 队列。≤ F 的 envelope 作为一个帧发出。> F
   （且 ≤ M、≤ `max_in_flight_bytes`）的 envelope 以下一个 `message_id` 分片；只有队列头部
   可以处于分片状态，因此至多一条分片消息在途。在两个分片之间，worker MAY 写心跳，并且
   只有在没有更早的未发送消息具有相同排序键、且它和更早的未发送消息都不是屏障时，才 MAY
   写队列中更靠后的一个小业务消息（[类别与排序键](transport.zh.md#类别与排序键)；
   worker 上行键是 `call/<call_id>` 和 `session/<session_id>`，屏障是 `Unwatch`、`Attach`
   和 `ResumeLeases`）。绝不让业务消息相互超越是最简单的正确选择。
4. **心跳**（[活性](transport.zh.md#活性)）：每个 `heartbeat_interval_ms` 发送一次；
   当 `heartbeat_timeout_ms` 内没有帧到达时关闭。
5. **限制：** 不要发送任何[解码限制](transport.zh.md#解码限制)会拒绝的内容（载荷大小、
   重复字段上限、节点/字段/深度限制、有效 UTF-8）；在接收时至少强制执行帧大小、M 和分片
   规则。
6. **关闭：** 冲刷之后以 WebSocket 状态 1000 有序关闭；任何错误都会关闭连接；把没有部分
   消息的 1000 视为优雅关闭。
7. **GoAway：** worker 链路目前没有。如果某个修订加入它，按
   [GoAway 与有序关闭](transport.zh.md#goaway-与有序关闭)处理：停止新的发送，冲刷，
   以 1000 关闭，在给定延迟之后重连。
8. **操作**（[worker 链路操作](worker-link.zh.md#worker-链路操作)）：每连接从 1 开始
   的请求 id 计数器；一张打开操作表，至多 64 个，按 request_id 路由每个 CallUpdate、
   SessionReply、AttachmentReply 和 WorkerEvent，并丢弃未知 id；操作在其最后一个应答处结束
   （Submit 为终止更新，Query/Cancel/SessionRequest/ResumeLeases/ListDevices 为一个应答；
   Attach 为 WorkerEvent 保持打开），或在 worker 为其发送 Unwatch 时结束，后者立即释放其
   槽位。Attach 使用同样 64 个槽位之一，并且每条连接至多允许一次。保持至多 48 个调用操作
   （Submit、Query、Cancel）打开，并在本地排队后续操作，使会话操作总能找到槽位。
9. **会话：** 应用[会话处理约定](sessions.zh.md#会话处理约定)中的租约/epoch、
   transcript、输入、轮次、恢复和审批规则。提示会触发状态获取；它不是被计入的通知。在围栏
   和释放时关闭 SDK/CLI；重连时先发送 Attach，然后 ResumeLeases，然后是在它们之后重发的
   会话操作和调用（二者都是屏障），且只在最新连接上；只要没有本地状态就带 `fresh` 获取。

**它可以跳过：** 多个重组缓冲区；轮转大消息调度器（轮次结构、至多两条并发分片消息）；FIFO
顺序之外的屏障处理（一个队列即可让 `Unwatch` 保持在原位）；按键的多队列调度器；在帧之间
插入心跳之外的控制优先级；以及所有 Go 内存核算（解码成本、共享预算、链路预留、消费者停滞
暂停）。其自身的内存界限是一个部分消息（≤ M）加上其接收队列。

## 一致性检查清单

- [ ] 使用 `wss`（TLS ≥ 1.2，如配置则用 CA 文件）；明文仅用于环回名称*和*环回拨号地址；不跟随重定向。
- [ ] 发送 `Authorization: Bearer <43-char token>`，无子协议、无压缩、无外来 `Origin`。
- [ ] 将 401/403 视为终止性，503 视为稍后重试。
- [ ] 恰好发送一个 Hello（`protocol_version = 1`；daemon 和 worker 进程：`boot_id` 为每个进程新的 UUIDv7，跨重连保留；仅调用的客户端不发送），在 Welcome 之前不发送任何其他内容；在 10 s 内完成握手。
- [ ] 将 Reject 视为终止性；检查 `negotiated_version == 1`、`principal_id`、`max_message_bytes` 是否在其上限之内、限制集是否有效，以及（如果依赖[最小实现子集](#最小实现子集)）`max_in_flight_messages == 1`。daemon：要求 `server_time_unix_ms > 0`，并将其用作分派年龄的锚点。
- [ ] 仅发送二进制帧，每帧一个 envelope，恰好包含一个已知载荷。
- [ ] 将 > F 的 envelope 作为分片发送：块 ≤ F，`message_id` 非零且严格递增，`index` 从 0 开始无缺口，`total_size` 只在 index 0 上，`last` 恰好在最后一块上，无嵌套分片。
- [ ] 发送时遵守 `max_in_flight_messages` 和 `max_in_flight_bytes`；接收时强制执行它们。
- [ ] 保持按键 FIFO（同一 call id 或同一 session id）和屏障顺序；假定不同键之间没有顺序。
- [ ] 接受分片之间的小消息和心跳；按完成顺序投递消息。
- [ ] 在遇到任何格式错误、乱序、超大或超时的分片时关闭，以及在关闭时仍有部分消息的情况下关闭。
- [ ] 无论流量如何，每个 `heartbeat_interval_ms` 发送心跳；在没有收到帧的 `heartbeat_timeout_ms` 之后关闭。
- [ ] 绝不发送违反[解码限制](transport.zh.md#解码限制)的 envelope（大小、重复上限、节点、字段、深度、组、UTF-8）。
- [ ] 通过冲刷并以 1000 关闭来停机；将其他关闭视为错误。
- [ ] worker 链路：在操作上发送非零 `request_id`，且绝不在一条连接上复用它（从 1 开始的计数器）。单向提供方上报和 Codex 账户更新携带 0。按 `request_id` 路由 CallUpdate/SessionReply/AttachmentReply/WorkerEvent，单独处理未经请求的 CodexAccountCommand 并丢弃未知操作 id；保持至多 64 个操作打开，包括 Attach 和所有会话操作；操作在其最后一个应答处结束（Submit：终止更新；Query、Cancel、SessionRequest、ResumeLeases、ListDevices 和 AttachmentRequest：它们的唯一应答；Attach：流直到 Unwatch/断开），或通过发送 `Unwatch` 结束，后者立即释放槽位且不获得应答；让 `Unwatch` 先于任何后续操作；将 `unknown` 和 `NOT_FOUND` 视为非终止的调用状态；通过重连并查询来恢复。
- [ ] worker 会话：每条连接至多 Attach 一次；公布 1..64 的容量；将 WorkerEvent 提示（除 UpdateMachine 外全部）视为可重复/可合并，并获取权威状态，对收到的每个 UpdateMachine 都要处理，因为它只发送一次；对于未持有的会话，用 AcquireLease 应答 Offer 或 Nudge；只中断 `turn_no` ≤ `interrupt_turn_no` 的轮次；在 Nudge RELEASE 或 READ_ONLY、DELETING 拒绝时中断并以 RELEASED 释放。在 TakeInputs 返回 STORAGE_FULL 时停止取走输入，并在活动轮次结束之后以 RELEASED 释放。
- [ ] 每条连接保持至多 48 个调用操作（Submit、Query、Cancel）打开，使会话操作总能找到槽位。
- [ ] 只在 AcquireLease 上使用 epoch 0，只要不持有本地状态就设置 `fresh`，并用 AcquireLease 重试丢失的 AcquireLease 应答；重连之后先发送 Attach，然后 ResumeLeases，然后是重发的操作；围栏其他每个会话读/写和 SubmitCall；只在其最新连接上发送会话操作；携带不透明的 tool_use_id；将 SESSION_FENCED、SESSION_READ_ONLY 和 SESSION_DELETING 视为终止性且未被记录。
- [ ] 用相同内容复用未确认的追加或事件 `batch_seq`，直到它被确认（被应答 INVALID 的事件批次视为已消耗；被应答 INVALID 或 LIMIT 的追加会作为失败上报给 SDK），将超大的 SDK 追加拆分为连续批次；在重试之间保留 ReportTurn 的 local_seq/phase；将已取走的输入 id 复用作 SDK uuid；只在 SDK result 之后标记已持久化 item，需要时将它们拆分到 PatchSessionState.persisted；记录欠下的调用通知。
- [ ] 在发送某个轮次的 ENDED 或后续轮次的 STARTED 之前，冲刷该轮次每个已排队的 PublishEvents 批次并等待确认（或 INVALID 消耗），使控制面轮次边界按 seq 顺序跟随该轮次的 worker 事件。
- [ ] 将 mirror_error 作为带 `transcript_incomplete` 的 ENDED 上报，进行修复，然后发送 TranscriptRepaired。
- [ ] 用同一 boot 在 TTL 内重连并 ResumeLeases；在租约丢失/释放时关闭 SDK 并确认 CLI 退出；对调用进行 Unwatch 而不发送 Cancel，并且绝不取消因围栏、停止或释放而关闭的查询的调用；在下一个输入之前注入 Recovery，而不自动恢复。
- [ ] 遵守[解码限制](transport.zh.md#解码限制)的上限、[字段上限](turns.zh.md#拒绝与字段上限)、8 MiB 的 transcript 批次/页（单条目例外）、其他每个会话 op 的 64 KiB 限制、128 事件批次、输入限制和一次性 grant。
