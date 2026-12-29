# transcript、输入与轮次

[English](turns.md) | 中文

## transcript 追加与事件重试

- `batch_seq` 按 (epoch, subpath) 从 1 开始并逐个递增。只有 `ok` 应答（无论是否去重）才会
  消耗它；Fenced、Rejected 或丢失的应答会使其保持未消耗。
- 处于或低于最后已提交序号的序号会返回 `ok.deduplicated = true` 而不写入，包括没有 uuid
  的条目。超过最后已提交序号加一的序号会返回 `rejected INVALID` 且不写入任何内容。
- 适配器保留未确认的批次。该子路径上随后的每次追加调用，无论是 SDK 对同一次追加的重试
  还是下一次追加，都会先用相同的 `batch_seq` 和完全相同的内容重发该批次，直到它被确认，
  只有在此之后才以新的 `batch_seq` 发送新条目。绝不要为已经发送过的条目分配新的
  `batch_seq`：没有 uuid 的条目会被写入两次。
- 无法放入一个 wire 批次的 SDK 追加（例如一个超过 8 MiB 的条目旁边还有小条目）会被拆分为
  连续的 `batch_seq` 值。此时原子性只按 wire 批次成立；在部分失败之后，重试从第一个未确认
  的 `batch_seq` 继续。
- 非空的条目 uuid 会独立地按 (session, subpath, uuid) 去重，包括跨 epoch。
- `STORE_UNAVAILABLE`：重试同一批次。`TRANSCRIPT_FULL`：不可重试；会话已变为只读。
  `INVALID`（例如超出上限的 uuid 或 subpath）和 `LIMIT`（每个会话超过 1024 个子路径）不可
  重试：适配器向 SDK 报告追加失败，丢弃该批次，并把下一个内容（例如修复追加）交给其未消耗
  的 `batch_seq`；该轮次沿 `mirror_error` 路径进入 BROKEN。因此上述"先重发"规则绝不会重发
  被拒绝的批次。
- 配额默认为每个会话 256 MiB、每个用户 20 GiB。每个条目在两个总量中都按
  `len(json) + len(uuid) + 64` 字节计算。

PublishEvents 的 `batch_seq` 按 epoch 从 1 开始：重复是 `ok.deduplicated` 而不写入，缺口是
`INVALID` 且不消耗任何东西，重试携带相同内容。与追加不同，处于下一个序号但未通过校验的
批次（超出上限的字段，或只有控制面记录的 kind：`APPROVAL_RESOLVED` (8)、
`TURN_INTERRUPTED` (9)、`SESSION_STATE` (10)、`TRANSCRIPT_GAP_ACCEPTED` (15)、
`TURN_STOPPED` (17) 或 `INPUT_ACCEPTED` (18)）会消耗其 `batch_seq`：控制面将其记录为已丢弃
并应答 `INVALID`，worker 继续使用下一个序号，因此一个坏事件不会冻结视图。worker 把每个
PublishEvents `INVALID` 都视为已消耗：这两种情况共享同一代码，而缺口只可能来自 worker 的
缺陷。`STORE_UNAVAILABLE` 和 Fenced 不消耗任何东西。

## 输入与轮次

TakeInputs 的重试会按首次投递的顺序返回该 epoch 中已取走且尚未持久化的所有内容。已取走的
输入仍然占用槽位和文本预算。延后的输入可以随同批次中能开启轮次的输入一起投递。暂存的 peer 附注
要求同一批次中选中一个用户输入。当会话的轮次被挂起时（其工作区或某个已启用的快照正在等待
准备，或某个快照欠一次合并的 rebase 或一次丢弃的重置），TakeInputs 不取走也不返回任何内容，
并且 Nudge 会省略 `REASON_INPUT`、`REASON_JOB` 和 `REASON_APPROVAL`；它们保持待处理，并在
挂起结束时发送。CLI 自行启动的轮次仍会运行。推送至 SDK 时使用 uuid=input_id，避免在同一
epoch 内重复推送。NORMAL（以及未指定优先级）会合并进正在运行的轮次，或在空闲时启动一个；
NOW 会先中断当前轮次。审批输入使用 NORMAL。

一条附注（`KIND_NOTE`）后跟同一 TakeInputs 批次中的另一个输入（该批次把附注放在最前）时，
会以 `shouldQuery: false` 推送，当应答中位于其之后的某个输入带 NOW 优先级时也以 NOW 优先级
推送，从而保持其位置。Claude Code 会把这样的消息记录为自身的 transcript 条目（其 uuid，
`queueTranscriptOnly`），不进行模型调用，并将其并入下一条会发起查询的消息，附注在前：附注
和那个输入运行同一个轮次。空闲时，CLI 仍会把每条这样的附注包在一个 `system/init` 和一个
`result` 中（没有模型调用，`num_turns` 为 0），它们只指名该附注：worker 不为它们报告任何
轮次，也不发布它们的任何内容；该附注计入下一个轮次，后者的视图事件先于该输入的事件发布；
一个轮次的 `system/init` 也会认领其 `user_message_uuids` 所点名的输入。如果这样的 init 与
其 result 之间发生模型调用，那么就真的会在其之后启动一个真实轮次；另一条系统消息则不会。
这样一条附注的失败 result 不会计入任何东西：附注会以静默、普通优先级再次推送（绝不用 NOW，
因为如果该轮次已经启动，NOW 会停止与之同行的那个输入的轮次）：正在运行的轮次会吸收它，
否则它会记录在那个输入之前或之后，取决于 CLI 先到达哪一处。当已记录的附注在 worker 的
中止宽限期（10 s）内没有后续轮次，并且与它们一起推送的任何输入都尚未被 CLI 公布
（`command_lifecycle` 已排队或已启动，且此后未取消：针对它的轮次即将到来，无论其
UserPromptSubmit 钩子耗时多久；一次取消会重新开始该界限），或者当查询先关闭时，它们会被
标记为已持久化（PatchSessionState），其视图事件会自行发布，并且与它们一起推送的输入不再
使会话忙碌。轮次之间的 `mirror_error` 会把已记录的附注保留为损坏轮次的 item，在修复之后
标记，且绝不再推送；已公布但尚未记录的附注会再次推送。在轮次中途，附注会像任何消息一样被
吸收（一个指名它的 `queued_command` 附件）。丢失的租约按附注自己的 id 找到每条附注，就像
任何输入一样。应答中的最后一个输入总是会发起查询。

ReportTurn 按 (epoch, local_seq, phase) 幂等。重复会保留 turn_no，不会两次递增 turn_count，
也不会重复持久化标记。STARTED 是属于新轮次的第一条 SDK 消息，并且必须使用下一个 local_seq
（该 epoch 的第一个轮次为 1）；一个其前驱从未 ENDED 的 STARTED 会以 INTERRUPTED 关闭那个
轮次，而针对它的迟到 ENDED 仍会应用其持久化标记和 `transcript_incomplete`，但不改变其结果。
针对从未 STARTED 的 local_seq 的 ENDED 是 `INVALID`。ENDED 跟随 SDK result，包括被中断的空
result，并携带结果 COMPLETED、INTERRUPTED、ERROR 或 STOPPED、不透明的 usage_json、可选的
`persisted` 和 `transcript_incomplete`。来源描述是什么启动了该轮次：空闲时推送的输入、空闲
时推送的通知，或 CLI 自身（例如子 agent 完成）。报告所有来源的轮次。

对于请求 fast 或 ultrafast 的 agent，ENDED 可携带 `ReportTurn.speed`。FastState 写明实际档位和可选原因（最多 64 个 UTF-8 字节）。Claude 冷却期间使用 standard。只有首次关闭未结束轮次的上报会更新 `AgentInfo.speed`。迟到、重复或标准档会话的上报不会改变它。

在发送某个轮次的 ReportTurn ENDED 之前，以及在发送其后续轮次的 STARTED 之前，worker MUST
冲刷属于前一个轮次的每个已排队 PublishEvents 批次，并等待每个批次被确认（或按事件重试规则
作为 INVALID 被消耗）。这包括其最终的 SDK RESULT 和 assistant 事件。控制面在轮次关闭时
分配边界事件序号，因此先冲刷可确保 TURN_STOPPED 或 TURN_INTERRUPTED 在持久 seq 顺序中跟随
冲刷之前排队的事件。上下文摘要可能在轮次关闭之后到达。

STOPPED 要求 worker 观察到一次可归因于应用于该轮次的用户 Interrupt 或 NOW 输入的中止。
按 epoch 和本地序号/分配的轮次号追踪归因，而不是按会话范围的标志。对于 Interrupt，在比较
中断级别之前等待 STARTED 分配的轮次号；重复或过期的提示不得影响后续轮次。对于 NOW，把
中止归因于实际投递时处于活动状态的轮次，按 input_id 去重推送，并且不要标记替换后的轮次。
空闲中断不改变任何东西，空闲的 NOW 输入会启动正常工作。自然完成或错误不会仅仅因为有一个
待处理的停止请求而成为 STOPPED。不明确的终止会报告为 ERROR。STOPPED 是一种轮次结果。
transcript 记录决定保存了哪些部分 assistant 文本。

停止时，worker 在 `ReportTurn.deferred_input_ids` 中列出尚未投递的附件输入和 Codex 尚未确认的插入消息与答案。
最多 32 个 ID，不能与 `persisted.input_ids` 重叠。首次以 STOPPED 结束该轮的事务会把这些输入
退回待处理队列，并设置 `deferred=true`。同一租约已取走但尚未持久化的其他输入也会退回队列，
保留原来的标记。这样，即使 worker 已经取走 NOW 消息，也能把这些输入带到替代轮次。
重复或迟到的结束报告不会再次延后投递。

只有出现能开启轮次的新输入，`TakeInputs` 才会一起返回这些延后的输入。worker 根据
`Inputs.Input.deferred` 将它们合并到同一次投递中。连接恢复或释放租约不会让它们自行开轮。
等待期间，租约可以按空闲状态释放，会话也可以转入冷存储。

INTERRUPTED 意味着一个未完成的轮次在没有确认的用户停止上报的情况下被关闭，包括租约丢失或
在 ENDED 到达之前就开始了后续轮次；它不是 worker 死亡或 transcript 丢失的证明。第一个提交
的关闭胜出。如果 STOPPED 的 ENDED 先提交，后续的租约丢失会保留它。如果丢失或强制关闭先
提交，迟到或被围栏的 ENDED 无法重新标记它，即使中断请求发生在丢失之前。已上报的镜像失败
仍会使会话变为 BROKEN，包括在结果确认为 STOPPED 的情况下。只读会话保持其状态。

存储为每个首次以该结果关闭的轮次记录恰好一个持久的 `TURN_STOPPED`（kind 17）或
`TURN_INTERRUPTED`（kind 9）边界，与结果在同一事务中；扇出在提交之后进行。它们的载荷分别
为 `{"turn_no":"<decimal uint64>","outcome":"stopped"}` 和
`{"turn_no":"<decimal uint64>","outcome":"interrupted"}`。十进制字符串保留了 JavaScript
uint64 精度。worker 发布 SDK result 和 assistant 消息，但不能发布其中任何一个边界事件。这两种 kind 在视图
截断中会不带载荷地保留；之后的重放会识别出类别，但不声称存在轮次关联。

每个租约丢失入口都会把一个打开的轮次以 INTERRUPTED 关闭：ReleaseLease（包括关闭、删除或
只读清理）、新 boot 上的 ReleaseWorkerLeases、ExpireLeases、过期租约的 SettleSession、
AcquireLease 的接管或新替换，以及 RecoverSession 的撤销。没有 ENDED 的后续 STARTED 使用
相同的关闭规则。删除和只读转换会在持有者收尾期间保留租约。被接受的 ENDED 保留其结果。
除此之外，Release 会把轮次以 INTERRUPTED 关闭。控制面重启和成功的恢复会保留一个打开的
轮次。

## 持久化标记

追踪在一个轮次中已投递但尚未持久化的 item：已推送的输入、已返回给 SDK 的调用、已交付的
作业通知，以及已投递的缺失历史提醒（`gap_notice_turn_no`，见下文"损坏的 transcript"）。
一旦 SDK result 到达（它跟随该轮次的最后一次追加），就将它们标记为已持久化，放在 ENDED 的
`ReportTurn.persisted` 中，或者当它们一起放不下 64 KiB 限制时，部分放在
`PatchSessionState.persisted` 中。该字段只允许用于在已上报 ENDED 或即将上报 ENDED 的轮次的
SDK result 之前投递的 item；标记是幂等的，ENDED 携带剩余部分。绝不要在其 transcript 已不
完整、且尚未修复的轮次上标记 item。带 ERROR 结果的 SDK result 仍会确认已投递的 item。在
任何 result 到达之前的 CLI 失败不提供此类证据。

**欠下的调用通知。** 当 MCP 以非终止结果（未知，或"仍在运行，你会收到通知"）向模型返回
调用时，在返回它之前把它加入 `PatchSessionState.awaiting_call_ids`（每个会话至多 16 个，
否则 `LIMIT`）。达到 `LIMIT` 之后，以最终的"结果不可用"文本返回该调用，而不是承诺通知，
这样就不存在没有其标记的承诺。这样的调用保留在 `SessionState.calls` 和 `Recovery.calls` 中，
带 `notice_owed`，在其被持久化之后也是如此。持有者用 CallQuery 轮询它，投递完成通知，并在
该通知被持久化之后，在 `Persisted.late_call_ids` 中列出该调用，从而清除标记。

文件记录的键包括设备、CLI 代理 ID（主线程为空）和解析后的路径。每条记录保存摘要和 `FileVisibility`。即使读者只看过部分文件或可见状态未知，设备仍会校验摘要。压缩或清空上下文时，主线程的文件可见状态会重置。所有读者共用下列记录上限。

已存储状态的上限：256 个 cwd，4096 条文件记录（最旧的被逐出），1024 条作业通知，1024 个
尚未持久化的模型调用加上 16 个带欠下通知的调用，64 个存活的 CLI 后台任务，32 个 grant。
完整的调用结果仍可通过 CallQuery 获取；SessionState 从不内嵌它们的输出。

## worker 事件载荷

以下字段位于 `payload_json` 中。除非标注为可选，字段都是必填的。worker 以
`{"turn_no":"<decimal uint64>","origin":"input"|"notification"|"cli"}` 发布 `TURN_STARTED`。
`ASSISTANT`、`USER` 和 `RESULT` 携带 Claude Agent SDK 消息 JSON。瞬时的 `ASSISTANT` 携带
SDK `stream_event`。一个已完成的块在块的最后一个 `content_block_delta` 之后、其
`content_block_stop` 之前，作为持久的 SDK assistant 消息发布，每个块一条。来自同一响应的块
共享 API 的 `message.id`，该响应的每个 `stream_event` 也以 `api_message_id` 携带它。文本、
思考和 `tool_use` 块都会流式传输：`tool_use` 块以 `input: {}` 开始，其输入以
`input_json_delta` 增量（`partial_json`）到达；随后响应以 `message_delta`
（`stop_reason: "tool_use"`）和 `message_stop` 结束。

流式思考块的持久消息可以在 `message` 旁边携带 Claude Code 自身的计时
`thinking_duration_ms`（绝不在 `message.content` 内部，因此不会向模型重放）。它是 SDK 内部
未文档化的字段（在 Claude Code 2.1.330 上测得，2.1.358 的二进制里仍有它）：一个正整数，即从块的 `content_block_start`
到其 `content_block_stop` 或被切断它的中断之间的完整毫秒数，只在唯一内容块就是该思考块的
消息上发送。较旧的 CLI 从不发送它，CLI 对其重放的历史也不发送它。worker 原样转发它，fake
worker 对 `/fake think` 以相同方式测量后发送它。Web 从这个字段显示思考块的耗时（重放时也
如此）；没有它时，从块的 `content_block_start` 到其持久消息之间、按该浏览器所见的流式传输
时间显示；两者都没有时，不显示耗时（"Thought for a few seconds"）。

对于 worker 为模型写的、而非用户输入或工具结果的消息，`USER` 事件会添加一个顶层
`circus_note` 字符串来指明其种类。该字段只属于视图事件，不会写入 transcript。种类：
`approval_retry`（审批所创建的输入）、`question_answer`（用户对问题审批的回答，一个
`KIND_ANSWER` 输入；作为普通用户消息推送，因此其视图事件携带 `circus_note` 而不带
`isSynthetic`）、`user_interrupt`（用户 Interrupt 的注解）、`previous_turn_interrupted`、
`recovered_call`（恢复时返回的调用结果）、`call_notice`（迟到调用的完成）、`job_notice`
（某设备后台作业的完成）、`lost_bgtask`（随其 worker 一起丢失的 SDK 后台任务）、
`bgtask_stopped`（用户用 StopBackgroundTask 要求停止某个后台任务；见"停止后台任务"）以及
`history_missing`（缺失历史提醒）。控制面写入的附注输入（`KIND_NOTE` 的 `Inputs.Input`）
以其 `note` 作为种类发布。快照类别包括 `ledger_problems`、`ledger_merged`、
`ledger_discarded`、`ledger_synced` 和 `memory_synced`。worker 投递该附注时视图会显示它。
快照附注以 `[circus ledger]` 或 `[circus memory]` 开头，并作为带 `circus_note` 的普通用户
消息到达 CLI。`TakeInputs` 把暂存的附注放在启动轮次的输入之前。同一种类的快照合并和同步
附注会合并，并在租约丢失之后保持暂存。它们不计入 32 个未关闭输入的上限，也不计入其他暂存
附注的八条附注上限。有关控制面如何记录和安装相应更改，见 Session ledger snapshots。对于
未知种类，或没有种类的合成用户消息，客户端将其视为发给模型的通用附注。

对于文本流中止，经测量的 SDK 会在 RESULT 之前发出带 `aborted: true` 的部分 assistant 块。
Interrupt 产生 `error_during_execution`。NOW 产生 `success`，以部分文本作为其结果。二者都有
`terminal_reason: "aborted_streaming"`。Interrupt 还会向 transcript 写入
`[Request interrupted by user]`，在中止响应的流结束之后（`content_block_stop`、
`message_delta`，以及带 `abandoned_blocks` 的 `message_stop`）作为 `user_interrupt` 附注发布。

在工具调用期间中断会产生该工具的 `tool_result`（Claude Code 的拒绝文本，并附一句更正说明
该调用在运行时被停止，`tool_result_meta` 带 `non_execution_kind: "user-rejected"` 和
`call_ended: "stopped_during_run"`），然后是
`[Request interrupted by user for tool use]` 附注，以及一个 RESULT，带
`terminal_reason: "aborted_tools"` 和 `stop_reason: "tool_use"`。Go fake worker 按 e2e 测试
从真实 worker 捕获的形态发布这些形状；对于被 NOW 中断的工具，它推断出相同的 `tool_result`
和 `subtype: "success"`，带 `terminal_reason: "aborted_tools"`。

**APPROVAL_PENDING**

仅由控制面记录，位于创建或合并审批的 RequestApproval 事务中，因此
它先于同一审批的每个 `APPROVAL_RESOLVED`，并且在 worker 于请求之后死亡时绝不会丢失。worker
不发布它。

它相对于调用自身事件的位置是尽力而为的。worker 在请求审批之前发布它所持有的该调用内容，
因此卡片通常跟随带其 `tool_use` 的 `ASSISTANT` 事件；但 CLI 独立于消息流调用
`canUseTool`，当 worker 的消息循环滞后时（背压、更早消息的 RPC），卡片可能先到。客户端接受两种顺序，
优先使用 `codex_item_id` 关联原生条目，缺省时使用 `tool_use_id`。两者不同时，
Codex 保留 approvalId 作为消费授权的工具调用 ID。

相同 (tool, device, match_key) 的新 TOOL 调用会合并到待处理审批，并记录
`APPROVAL_PENDING`，带有 `merged: true`、原审批的 `approval_id` 和新调用的 ID。
客户端在原卡片上显示合并提示，隐藏拒绝文本。所有调用共用一个名额、一次决定和一次重试。
重发原调用或同一问题不增加事件。待处理请求没有时限。

| 字段 | 类型与含义 |
| --- | --- |
| `approval_id` | 来自 RequestApproval 的字符串 |
| `kind` | 被拒绝的工具调用为 `tool`，向用户提出的问题为 `question` |
| `tool`、`device`、`tool_use_id` | 标识该工具使用的字符串。问题对 Claude Code 命名为 `AskUserQuestion`，Codex 同步提问用 `request_user_input`，异步提问用 `request_user_input_async`。问题和本机 Codex 工具审批的 `device` 为空 |
| `display`、`reason` | 审批提示中显示的字符串。工具请求的 `reason` 为空时，客户端提示该工具需要用户批准。问题的 `display` 是其第一个问题，其 `reason` 为空 |
| `input_json` | 采用该 agent 类型原生形态的问题输入，由 `SessionApproval.input_json` 规定 |

**PERMISSION_DENIED**

| 字段 | 类型与含义 |
| --- | --- |
| `type`、`subtype` | 字符串 `system` 和 `permission_denied` |
| `uuid`、`session_id` | SDK 消息 UUID 和 Claude 会话 ID |
| `tool_name`、`tool_use_id` | SDK 工具名和被拒绝的工具使用 ID |
| `agent_id` | 子 agent 的可选字符串 |
| `decision_reason_type`、`decision_reason` | 可选的决策来源和解释字符串 |
| `message` | 错误 `tool_result` 中携带的拒绝文本 |
| `written_at` | CLI 写出该消息的时间，RFC 3339 格式 |

worker 发布此事件，客户端据此把调用标为已拒绝。该事件和 `result.permission_denials` 中的记录都不会触发审批。模型收到 Claude Code 原本的工具结果。

如果 `canUseTool` 发起审批，当前轮次可以在等待审批期间结束。
被批准的输入会加入活动轮次，或在空闲时启动一个。它要求模型以新的工具使用 ID 重试。只有当
ConsumeGrant 返回 `allowed` 时，worker 才允许该重试。

Claude 和 Codex 都用 `SessionState.Grant.input_id` 标识普通优先级的重试输入。
读取授权和 TakeInputs 都不会激活授权。ReportTurn STARTED 用 `approval_input_ids` 报告
本轮投递的重试 ID（最多 32 个）。Claude 在中途收到重试时用相同的 local_seq 再报 STARTED。
Codex 把重试留到下一轮。ConsumeGrant 携带分配的 `turn_no`。轮次结束时（包括 STOPPED、失败、隐式中断和租约丢失），
删除重放记录和输入已持久化的授权。对尚未持久化的重试，解除未使用授权与轮次的绑定，
授权随输入排队，换 worker 也不受时间限制。恢复时若记录里已有该输入，则清除其授权。
只读或删除会在同一事务中撤销全部授权，并将所有待处理请求标为 `expired`。

worker 注册 `canUseTool`，并禁止 `EnterPlanMode` 和 `ExitPlanMode`（并拒绝权限模式
`plan`）。权限模式或某条 ask 规则要询问的调用会到达 `canUseTool`，而不是产生
`permission_denied`：worker 发布它所持有的该调用内容，按[操作](leases.zh.md#操作)中的
方式请求 TOOL 审批（控制面记录 `APPROVAL_PENDING`），并拒绝该调用，告知模型它已被发给
用户，在用户批准之前不得重试。worker 只转发 CLI 实际发出的 `permission_denied`。Auto 分类器、`dontAsk` 和部分拒绝规则可能触发该事件。PreToolUse 钩子拒绝调用，或路径规则拦下 Read、Edit、Write 时，CLI 不会发出该事件。

主线程上模型的 `AskUserQuestion` 会变成 QUESTION 审批：worker 拒绝该调用，告知模型这些
问题已展示给用户，并要求它结束轮次而不要猜测答案，答案会作为下一条用户消息
（`question_answer`）到达。控制面在用户回答时写入该输入：
`The user answered your questions: "<question>"="<answer>", .... Continue with these answers
in mind.`，每个问题和回答都是 JSON 字符串，回答先是其选中的标签，然后是用户自己的文本，
以 `, ` 连接。子 agent 的 `AskUserQuestion` 会在没有审批的情况下被拒绝；超过 32 KiB 的输入
会在不询问的情况下被拒绝，控制面以 INVALID 拒绝的输入会带原因被拒绝（用户会看到一个
scope 为 `step`、code 为 `question_request_failed` 的 `ERROR` 事件）；模型被告知它可以用更正后的调用再次提问。在 `dontAsk` 模式下，CLI 会在
`canUseTool` 之前自行拒绝 `AskUserQuestion`：不会询问任何问题，且该拒绝（一次
`permission_denied`，然后是一次 result 拒绝）绝不会变成审批。

**BGTASK_STARTED**

worker 在此 kind 下转发 CLI 自身的 SDK `task_started` 消息。

| 字段 | 类型与含义 |
| --- | --- |
| `type`、`subtype` | 字符串 `system` 和 `task_started` |
| `uuid`、`session_id` | SDK 消息 UUID 和 Claude 会话 ID |
| `task_id`、`description` | SDK 任务 ID 和显示描述字符串 |
| `tool_use_id`、`task_type` | 可选的原发工具使用 ID 和任务类型字符串 |
| `is_backgrounded` | 表示后台任务的可选布尔值 |

**BGTASK_ENDED**

worker 在此 kind 下转发 CLI 自身的 SDK `task_notification` 消息。

| 字段 | 类型与含义 |
| --- | --- |
| `type`、`subtype` | 字符串 `system` 和 `task_notification` |
| `uuid`、`session_id` | SDK 消息 UUID 和 Claude 会话 ID |
| `task_id` | 来自 BGTASK_STARTED 的任务 ID |
| `tool_use_id` | 可选的原发工具使用 ID 字符串 |
| `status` | `completed`、`failed` 或 `stopped` |
| `summary`、`output_file` | 显示摘要和输出路径字符串。路径可能为空 |
| `reason` | 可选，当 worker 自行结束任务时设置（`status` 为 `stopped`）：`worker_restart` 表示随其 worker 一起丢失的任务，随丢失通知一起投递；`session_released` 表示在 worker 关闭 CLI 时被杀死的任务（见下文） |
| `circus_output` | 可选，由 worker 添加：`{"output","total_bytes","truncated"}`，格式同 BGTASK_OUTPUT，即任务的最后输出（Claude Code 以 `\n[exited with code N]\n` 或 `\n[killed]\n` 结束它）。仅限后台 Bash（`task_type` 为 `local_bash`）；worker 没有时为缺席 |

worker 在任务结束时读取该输出，一次读取一个任务：先等待对在途任务的一次轮询（在结束之前
发出，因此其末尾可能缺少最后几行），然后再次读取该任务。消息循环最多为此等待 250 ms
（实测：结束后的读取在 2-17 ms 内应答），并且在一个两秒轮询周期内处理的结束共享该预算
（更早的结束等待过的时间也计入），因此一串通知最多每两秒让循环挂起 250 ms。时间不够时，
最新的输出读取结果顶上。因此 BGTASK_ENDED 先于 CLI 为告知模型而启动的轮次。在没有轮次运行
时到达的任务结束，是从它到达那一刻起 CLI 欠模型的一条通知：其间不会有空闲释放拿走 CLI，
并且任务的记录（`session_bgtasks`）会保留，直到投递该通知的轮次被持久化（其
`bgtasks_ended` 跟随该轮次的 ENDED）。在此之前死亡或关闭的 worker 会留下该记录，下一个租约
会告知模型该任务的丢失。当 CLI 先关闭时（一次修复），通知会像丢失通知一样随下一个输入到达
模型，并且一旦该输入的轮次被持久化，记录就会结束。

当 worker 为释放租约而关闭会话的 CLI 时（一次空闲释放，包括超过两小时任务保留期的释放或
控制面请求的释放、一次错误、worker 关闭或会话变为只读），关闭会杀死 CLI 的后台任务。在
释放租约之前，worker 会为其已发布且在其消息循环停止之后仍在运行的每个后台任务发布一个
BGTASK_ENDED（其间已结束的任务有自己的结束；其间已启动的任务会被包含）：采用 CLI 的
`task_notification` 形状，`status` 为 `stopped`，摘要措辞与 CLI 一致（`Background command
"<description>" was stopped`），已知时带 `output_file`（来自点名该任务的 Bash `tool_result`），
已知时带 CLI 的 `run_id`，`reason` 为 `session_released`，以及 `circus_output`：shell 任务的
最后输出在同一 250 ms 预算内于关闭之前并行读取，否则以最后一次轮询的结果顶上。此时不告知
模型任何内容：任务的记录保留（没有 `bgtasks_ended`），因此下一个租约会像对待已死亡的 worker
那样投递丢失通知（及其 `worker_restart` BGTASK_ENDED，客户端对已结束的任务会忽略它）。
丢失的租约或 worker 崩溃不发布任何内容；视图在恢复时得知该任务。

**CONTEXT**

持久和瞬时载荷都携带实际的 CLI `model` 和 worker 的 `selected_model`（为 CLI 选中的真实
ID）。回退可以改变实际模型，同时保留该选择。快照在被请求时捕获该选择。切换模型之后，
worker 在估算该选择下开始的响应用量之前会等待一个新窗口。用户的斜杠命令会使该选择变为
未知（上报为空字符串），直到 worker 再次显式设置它。载荷还包含 `used_tokens` 和有效窗口
`max_tokens`。启用自动压缩时，`compact_at_tokens` 给出窗口减去 CLI 自动压缩缓冲区后的值。
在一次 result 之后以及在一个压缩边界之后，worker 从 `getContextUsage({detail: "summary"})`
发布一个持久快照。每次读取有十秒的截止时间。每个 CLI 在被请求时为快照分配票据，并在发布时
进行估算。如果快照的票据超过最后发布的票据，且其 CLI 和租约仍能发布，该快照才会发布。按
票据的最新有效答案会更新所记住的窗口，即使其用量事件已被取代。每个 CLI 至多有两个 SDK
读取可以处于未完成状态。超时会丢弃该答案。读取在其底层 SDK 请求结束之前占用其槽位。
result 和轮次结束不会等待该答案。在一个轮次期间，一旦窗口已知，每个不同的主线程 assistant
响应都会根据其输入、缓存创建和缓存读取 token 贡献一个瞬时估算。

**SDK_NOTICE**

载荷保留整个 SDK 消息。状态消息和 API 重试消息是瞬时的。通知可以先于轮次到达，或在空闲时
到达。它们不会启动轮次。压缩边界、模型拒绝回退和无回退消息以及信息性消息是持久的。信息性
标签 `auto_mode_no_server_check` 保留其 ERROR 事件（scope 为 `step`，没有 code）。被拒绝或 allowed_warning 的限流事件在其
状态或窗口类型与此前的限流事件不同时是持久的。allowed 事件会重置该比较。用量上报独立继续。
模型 ID 和撤回的消息 UUID 直接来自 CLI。

**TOOL_OUTPUT**

这类临时事件的序号为 0。每次快照会替换 `tool_use_id` 对应的 Claude Code 前台 Bash 调用的上一次预览。`output` 是合并标准输出和标准错误后的 UTF-8 文本，最多包含末尾 8 KiB。十进制字符串 `total_bytes` 表示累计写入的字节数。布尔值 `truncated` 表示预览是否省略了开头的输出。系统不会保存、重放快照或将其发送给模型。

在本地会话中，命令运行约 3 秒后，CLI 会为 `local_bash` 任务发出带有 `is_backgrounded: false` 的 `system/task_started`。worker 每 500 毫秒轮询一次 `getTaskOutput(task_id)`，只发布变化的输出。它会忽略空读数，在收到 `task_notification` 或对应的 `tool_result` 时立即停止轮询，以先到者为准。如果 `task_updated` 带有 `patch.is_backgrounded: true`，任务就改用 BGTASK_OUTPUT。worker 无法得知观察者数量。控制面处理事件批次后，会丢弃无人查看的预览。在远程会话中，只有人查看会话时，控制面才会直接根据[守护进程链路](daemon-link.zh.md)上的报告发布输出变化。

**BGTASK_OUTPUT**

始终是瞬时的（seq 0，从不存储或重放；把其中的事件标记为持久的 worker 批次会作为 INVALID 被丢弃）。
当后台 Bash 任务（`task_type` 为 `local_bash`）运行时，worker 大约每两秒读取其输出（SDK 的
`getTaskOutput`，CLI 的 `get_task_output`：命令写入的最后至多 8 KiB），每个会话一次只读一个，
并在 `total_bytes` 或 `output` 变化时发布此事件。它在任务结束时、在一次被拒绝的读取之后以及
CLI 关闭时停止读取该任务。后台子 agent 不获得任何此类事件。载荷至多约 50 KiB（8 KiB 输出，
经 JSON 转义），远低于 256 KiB 的存活载荷上限。

| 字段 | 类型与含义 |
| --- | --- |
| `task_id`、`tool_use_id` | 来自 BGTASK_STARTED 的任务 ID 及其 Bash 工具使用 ID |
| `output` | 任务写入的最后至多 8 KiB，UTF-8 文本，包含转义序列；替换先前的内容 |
| `total_bytes` | JSON 整数：整个输出的字节大小 |
| `truncated` | 布尔值：`output` 只保存更长输出的末尾 |

**NOTIFICATION_DELIVERED**

设备后台作业在 worker 投递其完成通知时使用此 kind。Go fake worker（远程模式）也会像真实
worker 发布 Claude Code 的后台 Bash 那样发布设备后台 Bash 作业，以作业 id 作为 `task_id`：
在 `tool_result` 之前发 BGTASK_STARTED（其 `tool_use_result.backgroundTaskId` 点名该作业），
在会话处于轮次之间时从设备上该作业的输出文件读取 BGTASK_OUTPUT（每次读取一次 Bash 调用：
其大小和其最后 8 KiB，立即标记为已持久化），在投递此通知的轮次之前发带 `circus_output` 的
BGTASK_ENDED，以及按[停止后台任务](leases.zh.md#停止后台任务)所述支持
StopBackgroundTask（在设备上执行 TaskStop，在该轮次中产生 `bgtask_stopped` 附注；其间自行
退出的作业保留其退出状态）。它只在轮次之间处理停止请求和读取输出：一个长轮次会同时延迟
二者。在普通释放时，它会停止正在运行的设备作业并将其通知标记为已持久化，就像 Claude Code
的关闭会杀死其任务一样，因此作业在释放之后没有影响，下一个租约只告知模型其丢失；这些设备
调用和最后一次读取是有界的（关闭时不进行任何此类调用）。控制面为删除中或只读的会话请求
作业停止。它自身的设备调用携带以 `circus_` 开头的 `tool_use_id`，并立即标记为已持久化；
恢复绝不会将它们交给模型。fake 的限制：该界限覆盖设备调用，但不覆盖其在释放时的会话操作
（GetSessionState、PatchSessionState），后者像其他操作一样重试；并且在释放时 TaskStop 超时
的作业，其通知仍会被标记为已持久化，因此在非常慢的设备上，它可能在释放之后继续运行而没有
通知。

| 字段 | 类型与含义 |
| --- | --- |
| `job_id`、`call_id`、`tool_use_id`、`device` | 已投递的设备作业通知的字符串 ID 和设备名 |
| `state` | `exited`、`killed` 或 `lost` |
| `exit_code` | 来自 daemon 的 JSON 整数 |
| `output_path` | 设备输出路径字符串，可能为空 |

**TRANSCRIPT_GAP_DETECTED**

| 字段 | 类型与含义 |
| --- | --- |
| `subpath` | transcript 子路径字符串，主线程为空 |
| `unknown_parents` | 缺失的父 UUID 字符串数组 |

**ERROR**

| 字段 | 类型与含义 |
| --- | --- |
| `message` | worker 错误描述字符串，英文。这是 worker 或 CLI 自己对出错内部原因的说明，所以 Web UI 只在开发者模式下显示 |
| `scope` | `turn`、`start` 或 `step`：这个错误对会话的这一轮意味着什么（见下）。worker 发送的每个 ERROR 都带它 |
| `code` | 可选，snake_case 字符串，说明错误的原因或失败的是什么；只有 Web UI 有相应的话可说时才有。没有 code 的错误属于内部错误 |

`scope` 说明这一轮怎样了。worker 按自己的状态判断，而不看 code：它报告已开始的轮次（有轮次编号）正在运行时的失败结束这一轮；没有轮次在运行时的失败让轮次无法开始。

- `turn`：这一轮因这个错误而结束，它的 ENDED（以及 RESULT）报告 ERROR。CLI 在轮次中退出或失败，transcript 无法保存（`mirror_error`：每次失败一个 ERROR，随之失败的后续追加只写日志；Codex 的 rollout）或修复（对 Codex，修复失败轮次的 transcript 时出的错属于那一轮），worker 在轮次中失败，或者远程 Codex 会话的设备在准备这一轮的输入时消失（`device_unavailable`；输入等设备回来）。
- `start`：没有轮次能开始。worker 在自己没有轮次运行时释放租约，输入保持待处理，等下一个租约。会话的 agent 没有安装、工作目录不存在、远程 Codex 会话的设备不可用（以 IDLE 释放）、会话属于 worker 不运行的 agent 类型、权限模式未知、设备的项目上下文读取超时或因 daemon 故障失败（`DeviceResult.fault`：panic、内部错误、结果过大）、transcript 存储中没有 Codex 的线程历史（以 CODEX_THREAD_LOST 释放，会话随之变为只读），或者 worker 在没有轮次运行时失败：CLI 在 `system/init` 之前或空闲时退出或失败、设备工具不可用、Codex 打开或恢复线程或读取模型列表失败，或者它的 app-server 被退役。
- `step`：轮次中有一步失败了，但这一轮继续，它自己的 RESULT 说明它怎样结束。控制面拒绝了审批或提问请求（这次工具调用被拒绝，模型会得知），切换 CLI 的模型或推理强度失败（输入在 CLI 实际运行的设置下继续），某个事件太大无法发布（由这个错误取代它，轮次之间也会发生），Codex 的 steer 因轮次已结束以外的原因失败（输入等下一轮），或者 Claude Code CLI 发出了 `auto_mode_no_server_check` 通知。

code 说明用户能修正或等它过去的原因（`start` 的 code），或者轮次中失败的是什么（`step` 的 code），Web UI 会用自己的话、以各种界面语言向所有用户说明。没有 code 时，Web UI 只说这一轮因错误而结束、无法开始，或者出了一个错误而这一轮继续。worker 发送这些 code：

| Code | Scope | 原因 | 何时发布 |
| --- | --- | --- | --- |
| `agent_not_installed` | `start` | 接下会话租约的 worker 上没有安装会话的 agent | Claude Code：租约开始时或要启动 CLI 时，worker 上没有与其版本对应的 Claude Code。Codex：启动 app-server 时找不到 Codex，通过 worker 的失败错误（`The worker failed: …`）发布 |
| `cwd_not_directory` | `start` | 会话的工作目录在它的设备上不存在，或者无法读取 | 租约开始时，本地会话的目录不存在；或者设备对项目上下文调用返回了不属于 daemon 故障的错误：只有无法把这个目录当作目录读取时，daemon 才会这样回答，目录不存在、是一个文件、或位于无权读取的文件夹之下，它都一样回答 |
| `device_unavailable` | `start`；轮次报告开始之后为 `turn` | 远程 Codex 会话现在无法在它的设备上运行 | Codex 会话因设备或其隧道离线、消失，或者没有可用的隧道（隧道数已到上限）而释放租约时；待处理的输入会等到可以运行时再发送。如果设备在轮次报告开始之后消失（输入还在准备、附件还在传输），释放会以 ERROR 结束这一轮 |
| `approval_request_failed` | `step` | 控制面拒绝了工具审批请求（RequestApproval 被拒绝，比如 LIMIT） | Claude Code：来自 `canUseTool`，这次调用被拒绝。Codex：在 ask 模式下拒绝一个审批请求时 |
| `question_request_failed` | `step` | 控制面拒绝了提问请求 | Claude Code：模型的 `AskUserQuestion`（见上文）。Codex：`item/tool/requestUserInput` |
| `event_too_large` | `step` | 某个视图事件超过了 worker 能发布的大小 | worker 用这个错误取代那个事件时；消息里写明它的类型和大小 |
| `model_switch_failed` | `step` | worker 未能确认模型切换结果 | Claude Code 主会话中无法确认 `setModel` 的结果，或者 agent 会话切换失败。 |
| `effort_switch_failed` | `step` | worker 未能确认推理强度切换结果 | `applyFlagSettings({effortLevel})` 遵循同样的规则。 |

在 Claude Code 主会话中，如果切换被拒绝或跳过，而 worker 知道原来的模型或推理强度仍然生效，就会用 ReportSettings 上报。已发给 CLI 的请求超时后，输入照常交给 CLI，worker 暂不发布事件，等待应答。迟到的成功应答无需发布事件。迟到的拒绝应答确认原值仍然生效，worker 就会上报原值。如果接收这条输入的轮次先结束，或者查询先关闭，worker 会发布一次 `step` 错误，此后即使收到应答也不再上报。若切换失败时原值未知，例如刚执行过斜杠命令，也会发布 `step` 错误。agent 会话不能使用 ReportSettings，每次失败都立即发布错误。

控制面为 agent 的停止通知（`agent_stopped`）保留它最近一次的错误；它跳过 `step` 错误，这类错误从来不是这一轮或这次启动的问题。

Codex 轮次自身的失败以 `CODEX_ERROR` 事件到达，内容是 app-server 原样发出的错误通知。其中的 `error.codexErrorInfo` 说明原因，Web UI 从它推出同一类 code（见 Web UI 的 `readCodexError`）。

**SETTING_CHANGED 和 SETTINGS**

控制面用生效值替换主会话的选择时，会记录一条持久的 `SETTING_CHANGED`。例如，CLI 保持原来的推理强度时，事件可以携带 `{"setting":"effort","chosen":"high","effective":"medium","reason":"unsupported"}`。`setting` 为 `permission_mode`、`speed`、`model` 或 `effort`。`chosen` 和 `effective` 都用 SessionConfig 中的字符串表示。可选的 `reason` 是诊断文本，只在开发者模式下显示。授予租约时，控制面也可能重置模型不支持的速度或推理强度，原因为 `model_unsupported`。

控制面还会发布载荷为 `{}` 的临时事件 `SETTINGS`。客户端重新读取 GetSession，显示当前选择。上报已过期，或上报的模型或推理强度与选择相同时，这两种事件都不会产生。详见[设置上报](worker-link.zh.md#设置上报)。

## 损坏的 transcript

在 `mirror_error` 上，关闭查询并发送带 `transcript_incomplete = true`、不带 `persisted` 的
ENDED：会话变为 BROKEN。没有 mirror_error 的 CLI 失败会以 ERROR 发送 ENDED 且不带该标志
（随后释放）；它不会使会话变为 BROKEN。处于 BROKEN 期间：追加会被接受（用于修复），已经
取走的输入保持已取走且未持久化，新输入会被接受但不会被取走：BROKEN 期间 TakeInputs 不返回
任何内容，修复之后返回该 epoch 中已取走且尚未持久化的所有内容。RequestApproval 和
ConsumeGrant 应答 `rejected BROKEN`；worker 停止调用它们，直到 TranscriptRepaired，或直到
RecoverSession 结束其租约。持有者以普通追加重新导入缺失的批次（uuid 去重会丢弃已存储的
条目），用 `PatchSessionState.persisted` 标记已修复轮次的 item，然后发送 TranscriptRepaired。
BROKEN 会话不会提供给其他 worker；如果其持有者在修复之前释放或丢失租约，会话保持 BROKEN：
由另一个 worker 修复不在本版协议之内。用户随后可以停止该会话，或调用
`RecoverSession{accept_transcript_gap: true}`，后者只允许在 BROKEN 时使用。它首先撤销任何
已持有的租约（`LeaseRevoked`；该 epoch 被围栏，因此仍以旧上下文运行 CLI 的持有者无法继续），
然后将会话移动到 IDLE（或有未完成工作时为 QUEUED），并记录一个 `TRANSCRIPT_GAP_ACCEPTED`
事件，说明 transcript 存在缺口。下一个持有者从控制面所持有的 transcript 恢复，其中至少缺少
失败的批次；后续批次可能已在它们之后落地，因此空洞可能位于条目链的中间。

针对移除整个轮次、单个条目或尾部的空洞，对带空洞 transcript 的恢复行为进行了实测：CLI 不会
失败，不会提示空洞，也不会在存储中修复任何内容。尚未实测：把 `tool_use` 与其 `tool_result`
分开的空洞（当批次边界落在某个工具轮次内部时可能的形状，也是 Messages API 可能拒绝的一种）、
子 agent 子路径中的空洞，以及跨压缩的空洞。
- `parentUuid` 链中间的空洞会被桥接：模型按文件顺序看到每个幸存的条目，只缺少丢失的条目；
  当丢失使两个用户轮次相邻时，它们会合并为一条用户消息。下一次恢复会再次桥接同一空洞。
- 尾部的空洞与更短的对话无法区分：叶子成为最后一个幸存的对话条目，丢失的轮次被静默地
  省略。
- 在第一个未知父条目处截断已加载列表也会丢弃之后每个确实已持久化的轮次，因此不这样做。

worker 在加载 transcript 时的义务（在启动 SDK 查询之前调用 LoadTranscript）：
- 将每个已加载条目原样传给 SDK；绝不截断或重排。
- 检测链内部的空洞：某个条目的非空 `parentUuid` 不是该子路径中任何已加载条目的 uuid。该
  规则尚未在子 agent 子路径、sidechain 条目和压缩边界上测试；这些地方出现误报只会产生一个
  多余的用户视图事件。当上述标记非零时发现这样的空洞，就发布一个
  `KIND_TRANSCRIPT_GAP_DETECTED` 事件，点名该子路径和未知父条目，供用户视图使用；标记为 0
  时不发布任何内容。空洞留在存储中，并在每次加载时被再次发现，因此这会把该事件限制在
  接受之后的第一次恢复。它本身不添加提醒：只有在一个损坏会话的缺口被接受之后，存储才可能
  包含空洞，而该标记已覆盖这一点。
- 两个概念被区分开。未接受的断裂就是 BROKEN 状态本身；TranscriptRepaired 结束它，且不改动
  缺口标记。缺口标记 `Lease.transcript_gap_turn_no` 只表示"用户已接受、但尚未告知模型的
  缺口"：RecoverSession 将其设为出问题的那个轮次的 turn_no，只有对相等值的确认才会清除它；
  没有时为 0。它也覆盖尾部的空洞，而条目本身无法显示该空洞。
- 当标记非零时，在 worker 用推送消息（输入或通知）启动的下一个轮次中注入一条提醒，告知
  模型部分对话历史缺失；CLI 发起的轮次无法携带它，因此提醒会等待。在该轮次的持久化集合中
  以 `Persisted.gap_notice_turn_no` 设置为收到的值来确认它；只有当它仍等于已存储的值时，
  控制面才会清除标记。因此提醒只投递一次：在确认之前崩溃会重复它，除此之外不会重复。

worker 不变：worker 绝不通过 TranscriptRepaired 以外的方式清除 BROKEN，并通过常见的租约和
状态应答得知恢复后的状态；更早取走但在 transcript 中缺失的输入会像往常一样在下一个 epoch
回到待处理。`TRANSCRIPT_GAP_ACCEPTED` 只由控制面写入；包含它的 worker 批次是 `INVALID`
（见上文）。

## 恢复

恢复会列出每个尚未确认的 item，无论它由哪个 epoch 产生。它绝不相对 `epoch - 1` 计算，因此
一次重新挂接，或在中间一个什么都没做的 epoch 之后进行的一次获取，都会返回相同的 item。
- `calls`：每个尚未持久化的模型调用以及每个带 `notice_owed` 的模型调用（至多 1040 个），
  带 `returned`、`outcome`、`rejected_code` 和 `exit_code`。对于未返回的调用，查询它并注入
  其完整的终止结果（或一条正在运行任务的通知）；对于已返回的调用，只注入工具/设备/状态
  摘要，因为其输出可能已经在 transcript 中；对于带欠下通知的调用，轮询它并投递完成通知。
  至多 16 个调用可以处于在途状态。绝不重新执行。
- `lost_bgtasks`：由更早的 epoch 启动且从未结束的 CLI 后台任务（至多 64 个）。用原始
  tool_use_id 注入一条失败通知；在投递该通知的轮次的 item 被标记为已持久化之后，为该任务
  发送 `bgtasks_ended`。
- `previous_turn_interrupted`：最近的轮次在没有 ENDED 的情况下被关闭（例如因租约丢失），
  并且此后没有轮次开始。

新的 epoch 会先重排队：任何更早 epoch 取走的输入，如果其 uuid 已在 transcript 中则标记为
已持久化，否则回到待处理；任何更早 epoch 交付且未持久化的作业通知再次变为未交付（它们出现
在 `state.jobs` 中，`handed = false`）。重新挂接不会重排队任何内容。控制面也可以改为在更早
的租约丢失时（过期、撤销或释放）就重排队；两个时机给出相同结果，因为 uuid 检查在重排队的
那一刻运行。把恢复放在下一条用户消息之前；绝不自动恢复崩溃的轮次。仅恢复 item 不算未完成
工作，也不会让会话被调度。

## 状态

状态独立于租约所有权：IDLE 表示没有正在运行的轮次；QUEUED 表示有未完成输入或一个已完成
但未通知的设备作业且没有有效租约；RUNNING 表示有 CLI 轮次处于活动状态；READ_ONLY 表示会话
transcript 达到上限；BROKEN 表示 transcript 镜像不完整。STARTED 递增 turn_count；ENDED
回到 IDLE（当工作仍未完成且没有租约时为 QUEUED）。轮次期间的租约丢失会记录 INTERRUPTED，
发出 TURN_INTERRUPTED，并回到 IDLE/QUEUED。空闲的 CLI 子 agent 会阻止空闲释放。否则 worker
在配置的空闲间隔之后、没有待处理推送时释放（子 agent 最多可持有两小时），或者在空闲时收到
ReleaseIdle 时立即释放（此时正在运行的子 agent 会保留租约）。当保活开关打开且缓存状态为
WAITING、SCHEDULED 或 RUNNING 时，`keepalive_hold` 被设置。该保持会在连接期间暂停空闲定时器。
被暂停的定时器在保持清除或 worker 断开时按完整间隔重新开始。worker 在成功恢复时会再次读取
当前的保持状态。任一种空闲释放，在 CLI 没有要运行的内容时（没有已推送且未应答的输入，没有
后台任务或未投递的任务通知），会结束 CLI 的输入并让它自行退出，受宽限期约束，从而使其最后
一次 result 之后写入的内容（`last-prompt`、`cost-state`）在租约交还之前被存储；其间不启动
任何轮次，且每个工具使用都被拒绝。停止、错误或 worker 关闭会立即关闭 CLI。

## 拒绝与字段上限

SessionReply.rejected 代码有 INVALID、NOT_FOUND、STORE_UNAVAILABLE、TRANSCRIPT_FULL、LIMIT、
READ_ONLY、DELETING、STORAGE_FULL、NOT_OFFERED、提供方拒绝以及 BROKEN（损坏会话上的
RequestApproval 和 ConsumeGrant）。STORE_UNAVAILABLE 可重试，且意味着没有写入任何内容；
用相同的幂等键重试。传输层的 request_id 绝不是幂等键，并且会在重连之后改变。待处理审批和
未使用的授权在每个会话中各自最多 32 条。名额用满时挤出最早的待批工具请求（superseded）。
批准工具调用时，会在同一事务中创建一次性授权和一条审批输入。只读会话不接受审批。

**字段上限。** 控制面在每个会话操作和 SubmitCall 上检查这些字节长度，并以
`rejected INVALID`（SubmitCall：`CODE_INVALID`）应答违规而不写入任何内容。违反它们的
Attach，或 `max_sessions` 超出 1..64 的 Attach，会关闭链路。它们不属于解码器
（[解码限制](transport.zh.md#解码限制)）。

| 上限 | 字段 |
| --- | --- |
| 128 B | 每个 id：会话、调用、输入、审批、客户端消息、worker 和 Claude 会话 id、`tool_use_id`、`agent_id`、`TranscriptEntry.uuid`、`JobKey` 各部分、后台任务 id 和 `kind`；每个设备名；`SessionConfig.permission_mode` |
| 64 位十六进制数字 | `match_key`；`FileRecord.sha256`（或空） |
| 256 B | `tool`；`SessionConfig.model` 和每个提供方模型 id；每个 Attach 字符串；`Devices.Device` 的 `os`、`arch` 和 `hostname` |
| 1 KiB | `subpath`、作业和后台任务的 `description`、`display`、`reason`、`Rejected.message` |
| 4 KiB | `SessionConfig.cwd`、`PatchSessionState.Cwd.cwd`、`FileRecord.path`、`Job.output_path`、`usage_json` |
| 256 KiB | 普通输入文本 |
| 257 KiB | 包装后的 `peer_message` 输入文本 |

**最坏情况应答。** 在每个上限都达到时，由 `TestWorstCaseSessionReplies` 测得：

| 应答 | 编码字节数 |
| --- | --- |
| Lease | 25,624,697（≤ 25.5 MiB）：files 16.8 MiB，jobs 5.8 MiB，cwds 1.0 MiB，recovery calls 0.7 MiB，其余低于 0.2 MiB |
| SessionStateReply，所有区段 | 25,528,842（≤ 24.5 MiB） |
| TranscriptKeys | 1,051,668（≤ 1028 KiB） |

全部适配 M 以及[解码限制](transport.zh.md#解码限制)的结构限制；`Lease.state` 把调用留给
`Lease.recovery`，以便 Lease 保持在 8192 个消息节点以内。会话 op 请求侧受 64 KiB 规则约束，
追加和事件批次除外。

## 附件投递

`TakeInputs` 在 `Inputs.Input.attachments` 中按消息顺序传递版本 1 的元数据。worker 在 Claude 入队、Codex `turn/start` 或 `turn/steer` 之前逐个请求设备下载。模型收到附在正文末尾的名称、类型和路径。失败时写明原因并提示用 `attachment_read` 重试，继续投递。设备下载与内联读取相互独立。worker 按消息顺序识别 PNG、JPEG、GIF、WebP 文件，所有内联图片的 base64 总长度最多为 5 MB（5000000 字节）。放不下的图片保留设备路径并在说明中标明。每条消息的传输总时限为 120 秒，超时后继续投递并说明失败原因。内联图片会写入 Claude 记录或 Codex rollout，在清理前计入 256 MiB 的记录上限。默认 30 天清理时，记录和持久视图事件中的用户图片块会替换为与工具结果相同的占位文字。

worker 在空闲主会话传输附件前上报 `STARTED`，让停止操作可以定位该轮。停止会取消尚未交给 CLI 的传输。worker 通过 `STOPPED` 和 `deferred_input_ids` 保留未投递的输入，等待下一条触发轮次的消息。NOW 输入会先中断当前轮，再传输附件。Codex 的插入消息跨轮时按输入 ID 复用传输。
