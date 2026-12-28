# 租约

[English](leases.md) | 中文

## 围栏与租约

会话 id 是 1-128 字节的 `[A-Za-z0-9_-]`。每个 SessionRequest 恰好有一个 op；出现第二个
`op` 字段会关闭链路（[解码限制](transport.zh.md#解码限制)）。AcquireLease 使用 epoch 0；
其他每个 op 都要求非零 epoch。

**围栏**（fence）是（session, epoch, worker, boot, connection）：在该 epoch 上未过期的
租约，由该连接的 worker 和 boot 持有，并绑定到该连接。检查与任何变更 MUST 原子地发生。
不匹配会返回 `Fenced{epoch}`，携带当前 epoch，且不做任何变更。会话的 SubmitCall MUST 携带
非零的 `session_epoch` 和一个不透明的 `tool_use_id`（1-128 个 UTF-8 字节），并对
`call.session_id` 通过相同的围栏。否则 `rejected SESSION_FENCED` 是终止性的：本次提交既未
被记录也未被执行（由同一 `call_id` 的更早提交记录的调用不受影响）。只读或损坏的会话以
`SESSION_READ_ONLY` 被拒绝，删除中的会话以 `SESSION_DELETING` 被拒绝。二者都是终止性的且
不被记录。超过 128 字节的 `tool_use_id` 会是 `rejected INVALID`。两个字段都没有的
SubmitCall（调用 CLI 的那种）不是会话调用：它和以前一样被路由，除非 `call.session_id`
指向一个已存在的会话，此时给出 `SESSION_FENCED`。

`project_context` 使用与 `read` 相同的会话准入。worker 提供一个不透明的关联 ID 作为
`tool_use_id`。该调用不需要审批，也不产生会话视图事件或模型可见的输出块。它计入活动调用
上限，并从模型恢复和未持久化调用上限中排除。

[Claude Code 远程模式](../features/remote-mode.zh.md)下，daemon 返回 `environment.time_zone`，取 `TZ` 或 `/etc/localtime` 链接目标中 `zoneinfo/` 下的 IANA 名称，未知时为空。`ProjectContextResult.git` 存在表示请求的起始目录位于仓库内，包含关联 worktree 标志、当前分支、主分支、Git 用户、短状态（2000 个 UTF-16 码元加截断提醒）和最近五个提交。`TZ` 可带前导冒号，`zoneinfo/` 下的路径取其后的 IANA 名称。

读取[项目指令](../features/project-instructions.zh.md)时，daemon 从确认过的 Git 顶层目录逐级读到 `cwd`，每一级先读 `CLAUDE.md`，再读 `.claude/CLAUDE.md`。含导入在内最多读取 8,183 个文件。所有文件和导入的真实路径都必须在工作树内。无法确认顶层目录时，搜索和导入范围都限于 `cwd`。

只需记忆索引的请求设置 `skip_git`，跳过项目文件。恢复租约、压缩或清空后刷新指令时设置 `probe_git`，只运行限时两秒的 `rev-parse`。探测成功后，如果只请求探测或快照不完整，daemon 设置 `git.status_unavailable`。worker 保留仓库和 worktree 标志，省略 `# gitStatus`，恢复时探测成功后在后台请求完整状态，供边界钩子和子代理使用。主 CLI 可以在请求完成前启动。钩子刷新时，worker 最多等待 2.5 秒，超时就沿用上一份快照。每条命令限时十秒，标准输出缓冲区上限为 64 KiB。完整快照合计限时 25 秒。每条命令使用 `--no-optional-locks` 和独立进程组，daemon 在超时或返回时终止整个进程组。

在租约开始时，远程 Claude worker 以 `ProjectContextRequest.memory_dir` 提供租约的
`memory_path`。在每次 Claude CLI 启动之前，`LaunchEnv.memory_path` 提供当前路径。路径为空或只读时，worker 会
在 CLI 标志设置中把 `autoMemoryEnabled` 设为 false，并设置
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。路径可写时，标志设置启用原生自动记忆并设置
`autoMemoryDirectory`，以便本机 Claude Code 可以直接加载索引。CLI 不加载用户、项目和本地设置。
用户无法通过 `settings.json` 的 `env` 条目覆盖原生记忆设置。

在远程模式下，worker 将设备的类型化索引传入 `CLAUDE_COWORK_MEMORY_INDEX_CONTENT`。索引
读取缺失或失败会得到空值。对于返回的索引，如果超过 64 KiB、包含 NUL 或不是有效的 UTF-8，
worker 也会记录并丢弃它。如果后续启动时记忆路径变为可用或发生变化，worker 会刷新索引。上下文调用
本身的失败按租约开始时的情形处理。使用相同路径的保活 fork 会复用原始启动的索引。

**连接绑定。** 租约绑定到获取它或最后恢复它的连接。ResumeLeases 和幂等的 AcquireLease 会
将其重新绑定到调用方连接；此后，同一 boot 的任何其他连接上针对它的会话操作和 SubmitCall
都会被围栏拒绝。这使得重连相对于一条半开的旧连接有序，后者的处理程序可能仍在应用更早的
写入：一旦新连接已恢复，旧连接上就不会再有任何提交生效。因此 worker 只在其最新连接上发送
会话操作，并忽略在其已放弃连接上的应答。连接 id 是控制面内部的，从不出现在链路上。

**重连顺序。** Attach 和 ResumeLeases 是屏障（[类别与排序键](transport.zh.md#类别与排序键)），
控制面按接收顺序内联处理二者。重连之后，worker 先发送 Attach，再发送 ResumeLeases，只有
在此之后才排队它重发的会话操作和 SubmitCall；屏障使它们位于重新绑定之后，因此它们都不会
被围栏拒绝。控制面会把重发的 Nudge 推迟到连接拥有 Attach 流之后。

**生命周期。** 一个租约存活 60 秒。控制面每 20 秒延长每个绑定到活连接的租约，无需续期
消息；绑定到已关闭连接的租约自然过期（过期租约在 5 秒内被释放）。控制面启动之后，普通
租约会被延长，以便持有者即使经过更长的中断也能重连并恢复。将会话标记为删除中会把其租约
限制为从标记起两分钟，包括在延长、重新挂接、恢复和重启期间。过期清扫会发送 LeaseRevoked，
并只记录一次宽限期过期。worker 以最多 10 秒的退避重连。新的 worker 进程使用新的 `boot_id`；
控制面随后释放上一 boot 的每个租约。

**已断开持有者。** 控制面无法区分已死的 worker 进程和断开的网络，因此租约在其剩余生命周期
内会活得比持有者的连接更久：它不再被延长，因此在断开之后 40 到 60 秒过期（其最后一次延长
至多发生在 20 秒之前），并在再 5 秒内被释放。在该窗口内重连并恢复它的 worker 保留其轮次。
当 worker boot 的最后一条连接关闭时，它持有租约但没有活连接的每个会话都会得到设置为关闭
时间的 `Session.worker_disconnected_at_unix_ms`。一个瞬时的 `KIND_WORKER` 事件以
`{"disconnected_at_unix_ms":"<int64>"}` 公布该变化。

当租约再次绑定到已挂接的连接或结束时，该标记会清除。在 Attach 之前恢复的租约在 Attach 之前
保持标记。当新的 boot 在握手时释放该租约时，轮次中断会在此时公布，标记保持到当前 boot 挂接
或另一个已挂接的 worker 接手。如果当前 boot 在释放尚在途中时已经挂接，该标记会在释放被应用
时清除。当 worker 身份被撤销、删除或替换时，控制面也会清除该标记。对于跨 boot 变更保留的
标记，一旦自断开起至少已过 `LeaseLifetime + ScheduleInterval` 且该 worker 没有已注册的链路，
回退扫描会清除它。每次清除都会公布 `"0"`。该值保存在内存中，在控制面重启之后读取为 0，
直到另一个持有者断开。

**AcquireLease 对持有者是幂等的。**
- 如果该 worker 和 boot 已经持有未过期的租约且 `fresh` 为 false，它会跳过 Offer 检查、
  保留 epoch、将租约重新绑定到该连接，并返回同一个租约，`reattached = true`，即使会话是
  只读或删除中的也是如此，并设置相应的状态标志。
- 否则，除非该 worker 和 boot 已经持有该租约，它要求得到针对该连接的当前 Offer。它以
  `READ_ONLY` 拒绝只读会话，以 `DELETING` 拒绝删除中的会话。只读或删除中会话的持有者进行
  一次新获取，也会原子地释放该租约。对于新的持有者，会重新检查用户存储配额
  （`STORAGE_FULL`）。成功的新获取会递增 epoch，绑定 worker、boot 和连接，并应用
  [恢复重排队](turns.zh.md#恢复)。

当 worker 对某会话不持有任何本地状态（没有 epoch、`local_seq` 或 `batch_seq` 计数器，没有
已推入输入集合）时，它会设置 `fresh`，例如在它丢弃了该会话或从未得知该 epoch 之后。它的
计数器随后从新 epoch 的 1 开始，而不是与旧 epoch 的去重发生冲突（一个重新挂接的
`batch_seq` 1 会在未被写入的情况下被确认）。因此，丢失的 AcquireLease 应答会用
AcquireLease 重试，在重连之后也是如此：重试会发现租约由该 boot 持有，并且在 `fresh` 下
再推进一次 epoch。

在成功的 AcquireLease（新获取或重新挂接）之后，worker 调用 TakeInputs：Lease 应答携带
状态、只读和删除中标志以及中断级别，但不携带输入，并且待处理的 INPUT 或 APPROVAL 原因
不会因获取而被清除。在 Lease 应答被交给链路时仍待处理的原因，会在其后立即被 nudge。
当租约的 AcquireLease 操作处于打开状态时，租约会被延长，无论其应答等待多久；一旦该操作
在没有应答到达链路的情况下结束（发送失败、链路关闭）或处于未监视状态，租约就不再被延长
并会过期，除非 worker 再次恢复或获取它。

对某次 AcquireLease 取消监视的 worker MUST 将相应会话视为可能由自己持有（Unwatch 发出时
应答可能已在路上；客户端会将其丢弃）：在放弃该会话之前，它用 `fresh` 重试 AcquireLease，
然后释放所得到的东西。控制面标记未监视的获取是尽力而为的（它只记住每条连接最后 16 次
AcquireLease 操作），因此 worker 从未得知的租约可能一直保持持有，直到它过期或连接关闭。

worker 对每个会话同一时间至多发送一个 AcquireLease。有 AcquireLease 在途的会话算作已持有：
在应答到达之前会忽略针对它的提示。Lease 应答可能很大且分片，因此在其之后发送的 Nudge 常常
先到达；用第二次 `fresh` 获取来应答该 Nudge 会再次推进 epoch，并围栏掉第一次获取。

**ResumeLeases** 接受至多 64 个由该 boot 持有、尚未过期的 (session_id, epoch) 对。每个结果
相互独立：`ok` 并携带保留的 epoch（当持有者需要释放时设置 `read_only` 或 `deleting`），
或者 not ok 并携带当前 epoch。每个被恢复的租约都会重新绑定到该连接。

**ReleaseLease**：先关闭 SDK 查询并确认其 CLI 已退出。在已释放的 epoch 上重复该操作会返回
`ok.deduplicated = true`，直到获取到另一个 epoch，之后返回 `Fenced`；二者都意味着租约已经
不存在。

在（当前连接上）收到 `Fenced`、恢复失败，或针对所持 epoch 收到 `LeaseRevoked` 时，worker
MUST 关闭 SDK 查询、确认 CLI 进程已退出、在不发送 Cancel 的情况下 Unwatch 未完成的调用
操作，并丢弃本地会话状态。

**CancelCall 不受会话租约的围栏约束。** 关闭 SDK 查询会触发每个在途工具处理程序的 abort
信号。当查询因围栏、租约丢失、停止或释放而关闭时，处理程序 MUST NOT 将其变为 CancelCall：
下一个持有者会恢复那些调用。它应当改为 Unwatch 它们。CancelCall 只用于在租约被持有期间由
用户造成的取消（一次中断）。

## 提示

WorkerEvent 提示是电平触发的。UpdateMachine、Keepalive 和 KeepaliveCancel 是一次性命令。
电平触发的提示可以被合并或重复，不携带权威状态，也绝不取代围栏。控制面保留每个会话的
待处理原因，直到持有者对其采取行动（TakeInputs 清除 INPUT 和 APPROVAL；包含作业的
GetSessionState 清除 JOB；每次 GetSessionState 清除 KEEPALIVE；ReportTurn ENDED 清除
INTERRUPT；已投递的 Lease 应答清除 JOB、INTERRUPT、RELEASE、SETTINGS 和 KEEPALIVE，其状态随应答
携带。否则 RELEASE 保持待处理，直到租约结束）。在控制面重启之后，租约的第一次恢复会添加
INPUT、JOB 和 KEEPALIVE，有未确认的设置时还会加上 SETTINGS，并在正在运行的轮次处于或低于所存储的中断级别时添加 INTERRUPT。
每个 Nudge 携带会话已存储的中断级别和至多六个原因。控制面会把更长的列表拆分到多个 Nudge
中。它会重发：
- 在 `Attach` 之后，对该 worker 在该挂接连接上仍然待处理的每个 Offer：由同一 worker 和
  boot 的另一条连接持有的 Offer 会移动到该连接；
- 在每次成功的 ResumeLeases 结果之后，该会话的待处理 Nudge 原因。

**调度。** 有未完成工作且没有活租约的会话会在一条合格的已挂接连接上收到 Offer，该连接在
`max_sessions` 之下对租约和 Offer 都还有余量。调度器按
[提供方与启动环境](sessions.zh.md#提供方与启动环境)所述对 worker 排序。
没有候选者时它保持排队。存储会为本机会话检查机器，并强制执行任何显式的 worker 固定。
Offer 为其连接保留 30 秒；之后回退扫描（每 30 秒）会再次提供它，可能是在别处。因任何原因
被拒绝的 AcquireLease 会撤回会话不再需要的 Offer。

| 提示 | worker 行为 |
| --- | --- |
| Offer，会话未被持有 | AcquireLease，当 worker 对该会话没有本地状态时带 `fresh`。如果该会话正在被释放，记住该 Offer 并在 ReleaseLease 应答之后处理它。 |
| Nudge，会话未被持有 | 带 `fresh` 的 AcquireLease（除非该 boot 仍持有租约，否则 NOT_OFFERED）。 |
| 任何提示，AcquireLease 在途 | 忽略它，直到应答到达；该会话算作已持有。 |
| Nudge INPUT 或 APPROVAL | TakeInputs（被批准的请求以 `KIND_APPROVAL` 输入到达，已回答的问题在 Nudge INPUT 之后以 `KIND_ANSWER` 输入到达）。 |
| Nudge JOB | 带 `SECTION_JOBS` 的 GetSessionState。当调用的结果报告了它（`BashResult.job_id`）时，控制面会把会话调用的后台作业注册到会话（`SessionState.jobs`）；或者，对于在没有结果的情况下被结算为丢失的调用，在它被结算为丢失时（根据已为该调用的设备和 boot 存储的作业）、当迟到的结果到达时、或当来自该设备和 boot 的该作业的 JobEvent 或快照条目点名该调用时，也会注册；只有在该会话租约（`tool_use_id`）下被接纳、属于会话自己的用户的调用才会注册。它的结束（通过事件或快照）会向持有者发送 Nudge JOB（仅当该会话属于上报 daemon 的用户之一时），或当没有持有租约时提供该会话（一个其通知尚未交给的已结束作业是未完成工作）。作业的描述只有在调用的请求在结果时仍被保留时才会被填充。 |
| Nudge INTERRUPT | 仅当其 `turn_no` ≤ `Nudge.interrupt_turn_no` 时才中断当前轮次。如果 STARTED 尚未被应答，等待其 `turn_no`，然后比较。 |
| Nudge RELEASE | 中断正在运行的轮次，关闭查询，冲刷所需内容，并用 `REASON_RELEASED` 发送 ReleaseLease。 |
| Nudge BGTASK_STOP | 带 `SECTION_BGTASK_STOPS` 的 GetSessionState（见下文"停止后台任务"）。 |
| Nudge SETTINGS | 读取 `SECTION_SETTINGS` 确认提示，并应用主会话的最新选择。 |
| Nudge KEEPALIVE | 为 `keepalive_hold` 调用 GetSessionState。`SECTION_NONE` 即可。 |
| 针对所持 epoch 的 LeaseRevoked | 上述围栏流程。 |
| 针对所持 epoch 的 ReleaseIdle | 如果会话空闲（没有轮次在运行或启动，没有轮次结束正在被上报，没有输入正在被取走或推入而尚未被应答，没有后台任务正在运行或已结束而尚未告知模型——无论在 CLI 中还是仅在 worker 的附注中，没有 transcript 修复，没有未确认的 transcript 追加），即使设置了 `keepalive_hold` 也释放。结束 CLI 的输入并让它自行退出（在宽限期后关闭；其间不启动任何轮次，且每个工具使用都被拒绝），确认其退出，存储它退出时写入的内容（在同一宽限期内），冲刷，用 `REASON_IDLE` 发送 ReleaseLease。仅短暂忙碌的会话（轮次结束正在被上报、一次追加在途）会在那结束之后被释放，除非先开始了新的轮次或已过去 30 秒。否则保留它：不作应答。在请求之前排队、针对未完成工作的 Nudge 在消费时会丢弃它。仅有 KEEPALIVE 的 Nudge 可以与请求一同处理。 |
| 针对另一个 epoch、正在被获取或释放的会话、或未被持有的会话的 ReleaseIdle | 忽略它。 |

**中断是键控到某个轮次的电平。** `Interrupt` 把会话的 `interrupt_turn_no` 提升到正在运行
的轮次的 `turn_no`；没有正在运行的轮次时它不做任何改变。该值出现在每个 Nudge 和每个
SessionState 中，无论请求了哪些区段，包括 `SECTION_NONE`。重复或迟到的提示绝不会中断后续
轮次，而丢失的提示会在 ResumeLeases 之后重发。

## 只读、删除与存储压力

一次会超过条目上限或触及会话上限的追加会提交只读状态，使待处理工具审批和问题过期，并返回
`TRANSCRIPT_FULL`。同一事务会记录各请求过期，以及带
`{"state":"read_only","reason":"transcript_full"}` 的 `KIND_SESSION_STATE`。只读会话可以被
读取、重命名和删除。

删除会在返回之前标记会话，并将其从用户 API 中移除。worker 链路在每个 `SessionState`
（包括租约）和每个成功的恢复结果上携带 `read_only` 和 `deleting`。持有者还会收到 Nudge
RELEASE。

| 操作 | 只读会话 | 删除中的会话 |
| --- | --- | --- |
| TakeInputs、RequestApproval、ConsumeGrant、GetLaunchEnv、新获取 AcquireLease | `READ_ONLY` | `DELETING` |
| SubmitCall | `SESSION_READ_ONLY` | `SESSION_DELETING` |
| AppendTranscript | 在 transcript 上限内接受 | 接受并丢弃 |
| ReportTurn、PatchSessionState、PublishEvents、TranscriptRepaired、读操作、ReleaseLease、ResumeLeases、重新挂接的 AcquireLease | 接受 | 接受 |

在 RELEASE 或任何 `READ_ONLY`、`DELETING` 或 `TRANSCRIPT_FULL` 拒绝时，持有者会中断正在
运行的轮次，关闭查询，并用 `REASON_RELEASED` 发送 ReleaseLease。它会在 RELEASE 提示上读取
SessionState，以了解是否应跳过对删除中会话的冲刷。

用户存储配额门控 Offer 和输入投递。它包括逻辑 transcript 字节、全部有效附件版本、待绑定附件、原始 Library 条目大小和
活动上传预留。持有者在报告后续轮次或自主轮次之前会再次检查 TakeInputs。达到上限时，有
未完成工作的会话以 `STORAGE_FULL` 排队。TakeInputs 会在不取走输入的情况下返回
`STORAGE_FULL`，包括在正在运行的轮次期间。

持有者停止取走输入，报告正在运行的轮次的结束（如果有），然后关闭查询并以
`REASON_RELEASED` 释放。当会话或 Library 条目被删除、某个上传预留被释放或冷存储清理移除附件内容时，调度器会重新
评估该用户排队的会话。

有未完成工作且 transcript 被压缩或已清空的会话以 `QUEUE_REASON_RESTORING` 排队。控制面在
提供该会话或授予租约之前会在后台恢复 transcript。会话读取和监视使用已存储的视图。损坏的
包会把会话置于 `BROKEN`，此时接受 transcript 缺口会从空历史开始。

## 停止后台任务

`SessionService.StopBackgroundTask(session_id, task_id)` 在其 `session_bgtasks` 行上记录用户
停止某个正在运行的后台任务的请求：`stop_requested_at`，只设置一次。当某个任务的行是在某
可写会话的活租约的 epoch 下被记录的（由 `bgtasks_started` 记录，此后未结束）时，该任务算是
正在运行。该调用在任务运行期间是幂等的，否则为 NOT_FOUND：没有这样的会话（属于其他用户，
或已被删除）或行、只读会话、或已释放或丢失的租约（运行该任务的 CLI 已消失；视图显示任务
已结束，或者会在下一个持有者的丢失通知时如此显示，同时其行等待该通知）。每次成功的调用都
会以 `BGTASK_STOP` 唤醒调度器，该提示保持待处理，并在 ResumeLeases 之后重发，直到持有者
读取 `SECTION_BGTASK_STOPS`。`SessionState.bgtask_stop_ids` 列出被请求的任务（最多 64 个，
即已记录任务的上限），直到它们结束：`bgtasks_ended`，或某个丢失任务被持久化的丢失通知，
会删除该行及其请求。对列有请求的会话成功执行 ResumeLeases 会再次引发 `BGTASK_STOP`，因此
在控制面重启之前读取过该区段的持有者会再看一次。`AcquireLease` 的 `state` 不列出这些请求。

在 `BGTASK_STOP` 上，持有者读取该区段。对于其中每个正在运行且尚未被要求停止的任务，它先
向 SDK 推入一条附注，然后停止该任务（SDK 的 `stopTask`）：CLI 会结束它，并自行启动一个
轮次来告知模型，而已经排队的附注会在该轮次中被读取（以 Claude Code 2.1.330 测得：在
`stopTask` 之前或之后推入的消息都会并入该轮次）。该附注是一条用户消息（一个
`<system-reminder>`，不是 `isSynthetic`，后者会将其标记为不来自用户），在轮次取走它时作为
`USER` 视图事件发布，`circus_note` 为 `bgtask_stopped`，并带 `isSynthetic`，文本为 "The user
asked to stop background task `<task_id>` ("`<description>`") from the circus UI. Do not
start it again unless the user asks."。它陈述的是用户要求了什么，因此即使 `stopTask` 失败
它也依然为真，失败只会被记录日志（后续请求可能重试）。该消息位于 transcript 中，因此恢复
的 CLI 会再次读到它；它的 id 从不会被标记为已持久化（它不是输入），并且仅以它开始的轮次
仍以来源 `cli` 上报。在 worker 关闭（或查询以其他方式关闭）之前立即推入的附注，如果没有
轮次取走它，可能会丢失：它回到 worker 的内存中等待下一个输入，而关闭会丢弃该内存；任务的
丢失通知仍会在下一个租约时到达模型，因为任务的记录会一直保留，直到告知模型其结束的轮次被
持久化（[持久化标记](turns.zh.md#持久化标记)）。持有者不运行的被列出任务（它已结束，
或它从来不属于该 CLI）会以 `bgtasks_ended` 结束，使其离开列表，并且不告知模型任何内容；
仍欠其丢失通知的任务（等待中、已推入，或处于正在结算的轮次中）会留给该通知，其持久化会
结束它。在轮次运行期间请求的停止也以相同方式工作：附注和已停止通知会到达该轮次或下一个
轮次。

## 操作

| 会话 op | 成功的 SessionReply | 规则 |
| --- | --- | --- |
| AcquireLease | lease | 如上所述使用 `fresh`。epoch、稳定的 claude_session_id、has_transcript、`state`（cwds、files、jobs 和 grants）、`recovery`、共享的 SessionConfig、`reattached` 和 `transcript_gap_turn_no`（[损坏的 transcript](turns.zh.md#损坏的-transcript)）。NOT_OFFERED、READ_ONLY、DELETING 和 STORAGE_FULL 如上所述。新的持有者受该 worker 针对该会话 agent 的提供方的门控：未选择提供方，或所选提供方不提供该会话的模型，为 PROVIDER_UNAVAILABLE；提供方对该模型的配额耗尽，为 PROVIDER_EXHAUSTED；提供方达到其上限，为 PROVIDER_FULL（不写入任何内容）（[提供方与启动环境](sessions.zh.md#提供方与启动环境)）；重新挂接的持有者不受门控。 |
| ReleaseLease | ok | 原因 IDLE、RELEASED、ERROR、FENCED、PROVIDER 或 CODEX_THREAD_LOST（仅 Codex）；放弃所有权；重复行为如上所述。 |
| GetLaunchEnv | launch_env | 在每次 CLI 启动之前。租约提供方的变量，最多 72 个：凭据的变量（API 端点为 `ANTHROPIC_*`，OAuth 令牌为 `CLAUDE_CODE_OAUTH_TOKEN`），然后是自定义变量。当其 secret 无法解密或它不再提供该会话的模型时为 PROVIDER_UNAVAILABLE。绝不记录日志。 |
| LoadTranscript | transcript_page | 不透明的 subpath（空 = 主线程）、排他的 after_seq、max_bytes 1..8 MiB。如果可用，至少返回一个条目，即使该条目单独就超过 max_bytes；它必须连同其信封一起适配 M。在 next_seq 处继续，直到完成。 |
| ListTranscriptKeys | transcript_keys | 至多 1024 个 subpath。 |
| AppendTranscript | ok | 原子追加；已编码条目至多 8 MiB，或一个适配 M 的更大条目。JSON 是不透明的，绝不解析。重试规则：[transcript 追加与事件重试](turns.zh.md#transcript-追加与事件重试)。 |
| TakeInputs | inputs | 原子地取走待处理输入，并按投递顺序返回该 epoch 中取走的所有未持久化输入。每个应答至多 32 个输入和 2 MiB 文本。每个输入至多 256 KiB 文本，peer 附注为 257 KiB。 |
| ReportTurn | turn | STARTED 和 ENDED 返回同一个分配的 turn_no。规则：[输入与轮次](turns.zh.md#输入与轮次)。 |
| PatchSessionState | ok | 幂等的 upsert/标记。cwd 以 `agent_id` 为键，文件以 (device, agent_id, path) 为键，CLI 任务以 task_id 为键。空的 sha256 会删除该读者的这条记录。`reset_file_visibility_for_agent` 清除该读者的文件可见状态，保留摘要。在 MCP 返回时立即把返回的调用标记为已返回，把作业在投递给 SDK 时标记为已交付；`persisted` 和 `awaiting_call_ids`：[持久化标记](turns.zh.md#持久化标记)。 |
| GetSessionState | state | 空的区段 = 全部；否则至多七个不同的区段（cwds、files、jobs、calls、grants、bgtask stops、settings），或单独使用 `SECTION_NONE` 只获取 `read_only`、`deleting`、`interrupt_turn_no` 和 `keepalive_hold`。这四个字段总是被返回。每次读取都会确认 Nudge KEEPALIVE。`SECTION_JOBS` 确认 Nudge JOB，`SECTION_BGTASK_STOPS`（`bgtask_stop_ids`）确认 Nudge BGTASK_STOP，`SECTION_SETTINGS` 确认 Nudge SETTINGS。仅元数据；调用输出请使用 CallQuery。 |
| ReportSettings | ok | 每次上报一个设置的选择值和生效值。过期上报同样返回 ok。 |
| PublishEvents | ok | 每批至多 128 个，通常每 100 ms 一次；共享 SessionEvent.Kind，带 json 和 ephemeral。`batch_seq` 按 epoch 计，重试规则同 AppendTranscript。 |
| RequestApproval | approval | TOOL：按 (session, tool, device, match_key) 合并待处理请求；应答包含 approval_id 和 deduplicated。`match_key` 是 64 位小写十六进制数字组成的 SHA-256。对于 Claude Code，它对 Bash 命令或 Write/Edit 路径进行哈希。对于 Codex 见其[审批规则](sessions.zh.md#codex-会话设置与审批)。显示、原因和 tool_use_id 不会改变它。QUESTION：按 tool_use_id 合并；只有同步提问才会取代之前的同步提问（产生状态为 `superseded` 的 `APPROVAL_RESOLVED` 事件）。异步问题独立保留。 |
| ConsumeGrant | grant | 原子地为 `tool_use_id` 找到并消耗一个绑定到当前 `turn_no` 的匹配授权。在同一轮内，用同一 tool_use_id 和相同的 (tool, device, match_key) 重复操作会重放 `allowed = true` 而不消耗另一个；同一 tool_use_id 搭配另一个键会得到 `allowed = false`。只有 allowed=true 才允许钩子放行。 |
| TranscriptRepaired | ok | BROKEN → IDLE，或有未完成工作时为 QUEUED；绝不触及缺口标记 `transcript_gap_turn_no`。幂等；在任何其他状态下无变化地返回 ok。 |

## 提示缓存保活

Claude Code 主会话可以启用保活。为 Codex 会话启用它会返回 FAILED_PRECONDITION。

`ReportCache` 和 `ReportKeepalive` 是受围栏约束的 SessionRequest 操作，应答为 `ok`。控制面
从其接收时间中减去所报告的年龄。缓存上报记录主线程的请求开始、上下文 token、TTL 档位、
前缀稳定性、模型和租约提供方。未知的 TTL 会保留最后已知的档位，或在有了已知档位之前使用
五分钟调度。较旧的上报不会改动较新的缓存样本或刷新。无论开关打开还是关闭，缓存都会被
跟踪。

调度器使用已存储的过期时间和开关。在前缀稳定时，空闲会话或正在等待审批或回答的会话可以
在当前 epoch 上收到一个 `WorkerEvent.Keepalive`。无租约的会话只会在这样的 worker 上收到
`Offer{keepalive: true}`：该 worker 所选提供方与缓存上报匹配、并提供该缓存的模型（不一定是
会话当前的模型），并且对于本机会话，只会在其设备的本机 worker 上收到。AcquireLease 会为
仅保活的租约检查缓存的提供方和模型。Offer 和所产生的租约在 `TakeInputs` 投递工作之前
（包括跨越一次新获取）都不计入 worker 和提供方槽位。worker 在取走输入之前检查其本地容量。
存储会在取走输入的同时原子地检查提供方容量。被拒绝时，worker 以 `REASON_IDLE` 释放租约，
待处理输入回到正常调度。`GetLaunchEnv` 不会改变租约类型。当 fork 之后没有真实工作时，
worker 以 `REASON_IDLE` 释放仅保活的租约。

一个 `Keepalive` 包含每会话的尝试 ID、epoch、最新开始年龄、超时、缓存的模型和主线程上下文
大小。worker 按 `worker_link.proto` 的规定运行 fork，并在有新输入、绑定丢失或收到匹配的
`KeepaliveCancel` 时取消它。关闭开关、归档和删除会发送该取消。worker 在进程退出和清理之后
重试上报，直到链路应答或结束。控制面会保留一次尝试，直到其上报提交，或其启动预算、超时和
30 秒的退出宽限期过去。租约变更和重启会保留该预留。未知或已上报的 ID 会被确认，而不应用
结果。一次成功的尝试会从 fork 的开始重新计算过期时间。每次过期最多尝试三次，五分钟档位在
失败之后至少间隔 10 秒，一小时档位至少间隔 30 秒。重试必须在过期之前容纳其完整超时。在
窗口临近结束时显式启用，可以在缓存仍然有效时立即尝试。新的轮次会重置该限制。

`UpdateSession.keepalive` 更改每会话开关，并在已归档会话上返回 `FAILED_PRECONDITION`。手动
和自动归档都会清除该开关。`KIND_CACHE` 是开关和缓存的序号为零、瞬时的快照，包括最新的
前缀稳定性标志。整数时间是以十进制字符串表示，枚举值是不带前缀的小写名称。
`KIND_KEEPALIVE` 是每次尝试上报的持久控制面记录，包含结果、TTL、可用时的 token 计数、预期
上下文大小、时长和诊断消息。这两个事件都不会改变活动状态或未读状态。
