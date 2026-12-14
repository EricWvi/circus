# daemon 链路上的 Ledger 快照

[English](ledger-snapshots.md) | 中文

## 会话 Ledger 快照

主会话在其设备上，为创建时启用的每个仓库各有一个普通目录。Ledger 使用
`<work_root>/.circus/<session_name>/ledger/`，memory 使用
`<work_root>/.circus/<session_name>/memory/`。控制面在准备快照之前持久化
设备与 `SnapshotLocator`。其 work root 是绝对的起始目录，适用时包括项目
工作区。其会话名不可变。控制面使用该 locator 以及外层会话 ID
`ledger-<session_id>` 发送四个设备调用，两种类型都是如此。
worker 在其 Ledger 提示词中包含就绪的 Ledger 路径。agent 获得其
主会话的就绪路径，文件工具为只读访问。

| 调用 | 操作 |
| --- | --- |
| `prepare_ledger` | 从记录的 base 出发，按有序分块安装一个快照。对该 base 上已有且属己的快照重试可立即返回 READY。Reset 会替换属己的快照。 |
| `collect_ledger` | 把目录树与其 manifest 比较，返回变更内容、删除、回退和问题。当控制面提供了相同哈希时省略字节。过大的收集不会改变变更集。 |
| `rebase_ledger` | 校验已知变更和预期文件哈希，应用编辑，然后记录新的 base。STALE 结果会触发一次全新的收集，并在存在时同时报告当前 manifest 的 base。 |
| `remove_ledger` | 使用存储的绑定移除属己的快照及其元数据，包括在会话删除之后。 |

一个 prepare 分块至多包含 4096 个文件和 8 MiB 内容，不含 Ledger 生成的
`INDEX.md`。没有主线 commit 时，base 为 Git 的空树 ID。空的 Ledger 准备
会携带其生成的索引。空的 memory 准备是一个文件数为零的最终分块。
控制面在每次调用时检查设备与 locator 的绑定，并要求 READY 路径
与之匹配。

视图是一个主线 commit。会话合并之后，控制面安装其完整的主线目录树，
并在其上叠加收集之后所做的整文件编辑。manifest 的 base 命名实际安装的
目录树，它可能与视图不同。丢弃会恢复到变更集的 base。
干净的、就绪的快照会在轮次之后、会话空闲期间 main 前进时，或在
由输入驱动的轮次之前，同步到固定的 head。打开的变更集会冻结其对应
类型的同步。当当前视图尚未被收集，或自上次收集以来有轮次结束时，
控制面会先收集再同步。

控制面使用 SQLite 中记录的 head 检查两个视图，并在 `TakeInputs` 事务中
扣留用于启动轮次的输入。检查之后发生的发布可能使该轮次停留在
其当前视图上，就像发布恰好在轮次开始后落地一样。设备在线时，轮次会
等待同步，或等待一次收集来确定快照是否干净。已投递的输入可以在
之前的视图上启动轮次。设备离线时，允许该轮次进行，直到某个步骤已被
派发。已派发的安装会在退避期间继续保持扣留。其他同步失败会释放扣留，
并在之后的空闲边界重试。状态把进行中的同步报告为 `APPLYING_SYNC`。

控制面在派发之前持久化预期状态和目标状态、有界的笔记条目列表以及
被省略的计数。大型 Ledger 安装使用有序请求，每个请求至多 4,096 个编辑
和 8 MiB 内容，`INDEX.md` 不计入内容限制。每个检查点记录确切的
manifest base，以及 daemon 所应用编辑的写入回执。丢失的回复和过期的安装
会使用 `current_base_commit`、写入回执和一次收集来核对。只有最终安装
才会推进视图。被扣留的 merge 笔记和 sync 笔记按仓库类型合并，并在租约丢失后
保持扣留。它们随下一个轮次启动器一起发出。

Claude Code 的 worker 会拒绝 Explore 和 Plan 子 agent 的文件写入工具。
对于 agent 会话，它在授予权限之前会对照 Ledger 和 memory 快照检查写入。
远程检查使用清理后的设备路径，而本地检查还会为已存在的路径解析
符号链接。在当前启动可用的快照内进行的远程 agent 读取会把该快照作为
`ReadRequest.allowed_root` 携带，因此 daemon 会校验解析后的文件仍位于
其中。Bash 保留其正常访问权限。

### Daemon

**布局。** 快照数据位于
`<work_root>/.circus/<session_name>/<ledger|memory>/`。daemon 在已存在的
work root 之下创建该布局，并在需要时向 `.circus/.gitignore` 追加通配符 `*`，保留现有内容。在保留目录
`.circus/.snapshot-staging/` 下，每个快照键都有自己的目录，用于
分块、rebase 恢复文件和 manifest 的时钟探测。在 daemon 状态目录
（`$XDG_STATE_HOME/circus/snapshots` 或 `$CIRCUS_HOME/state/snapshots`）中，
由会话 ID 和类型派生的键标识锁、持久所有权记录和 manifest。daemon 先
解析状态目录的符号链接祖先，然后在打开该目录及其内容时不跟随
符号链接。

第一次 prepare 会解析 work root 并记录其真实路径。如果 locator 现在
解析到不同的路径，后续调用会以 `NOT_OWNED` 拒绝。daemon 通过
钉住的目录描述符打开记录的路径和布局，不跟随符号链接。它在返回
快照路径或删除数据之前会重新检查设备号和 inode。READY 以 locator 的
原始形式返回路径。持久目录标识使用 inode，并在 Linux ext4 和 ZFS 上
使用文件系统 ID。其他文件系统和 macOS 使用 inode，因为它们的 statfs ID 可能
缺失或依赖于挂载点。`PATH_CONFLICT` 表示布局中存在符号链接或意外文件。
`CROSS_DEVICE` 表示 work root 之下有挂载跨越。
`WORK_ROOT_MISSING` 表示 work root 缺失。已存在但没有匹配的持久
所有权的目标为 `NOT_OWNED`，即使在 reset 或移除时也是如此。与该键存储
绑定不同的 locator 为 `INVALID_REQUEST`。无法解析的状态目录为
`STATE_DIR_UNKNOWN`。Windows 上的快照调用不受支持。

**Manifest。** JSON：对每个 base 文件给出其路径、大小、以纳秒计的修改时间
和 inode 变更时间、inode 和小写十六进制 SHA-256，按路径排序，另外还有
base commit 和 `written_at_ns`，后者是快照自身文件系统的时间戳，取自
staging 中一个位于快照之外的探测文件。daemon 用已同步的临时文件原子地
替换 manifest，并同步其目录。Collect 和 rebase 既需要属己的目录，也需要其
manifest。没有 manifest 的属己目录在这两个调用中为 `ABSENT`。暂时缺失的
目标会在状态中保留其 manifest。显式移除或已提交的替换会清除旧的
manifest。目录同步在 macOS 上受支持时使用 `F_FULLFSYNC`。

**Ledger 路径与内容。** 路径是相对的、以 `/` 分隔、不含控制字符的有效 UTF-8，
至多 4096 字节，没有空段、`.` 或 `..` 段，也没有超过 255 字节的段。
内容是至多 256 KiB 的有效 UTF-8，但 ledger 生成的索引除外：位于顶层的
`INDEX.md`（每个快照都持有它；空 ledger 的该文件以 Git 的空树为 base commit，
是一个空表，表示还没有任何决策），它至多可容纳 `MaxIndexBytes`
（64 + 4096 × 2848 字节，约 11 MiB：每个决策一行，其标题中的 `<`、`>` 和 `&`
各占五字节），且不计入分块或 rebase 的 8 MiB 内容。其他任何情况、
一个请求中重复的路径，或不是 40 或 64 个小写十六进制数字的 base commit
都是 `INVALID_REQUEST`。在 macOS 上，其文件系统通常会把大小写或 Unicode
规范化不同而实为同一名称的两个名称视为一个，所以两个请求路径（或其目录）
若会成为同一个名称（规范无大小写匹配），会以 `INVALID_REQUEST` 拒绝并
指出它们；此检查在单个请求内、一次准备的各分块之间，以及对于 rebase 的
写入路径与快照中已有路径之间生效（某个编辑删除的文件不计入，因此
仅大小写不同的重命名可行）。在其他平台上，这类名称会像其他名称一样
被准备，而最后一个分块会检查文件系统恰好持有请求的路径，从而捕获
那种仍然把它们折叠的文件系统。ledger 的校验会在变更集中拒绝这类名称
（产生一个指出两个路径的问题），因此通过变更集写入的 ledger 不包含
这类名称。

**Memory 路径与内容。** memory 有一个扁平目录，至多包含 200 个常规的 UTF-8
文件。名称匹配 `[A-Za-z0-9._-]+\.md`，并且在每台设备上按 ASCII 大小写
折叠唯一。每个文件可容纳 64 KiB，整棵树可容纳 2 MiB。`MEMORY.md` 是普通
文件。空仓库有零个文件，并使用 Git 的空树 ID 作为其 base。

**准备。** 分块至多包含 4096 个文件和 8 MiB 内容，不含生成的 Ledger
索引。分块编号从零开始按顺序递增。最后一个被接受的分块可以重复。
在一次准备进行期间，其他索引为 `INVALID_REQUEST`。暂存文件会被同步并
安装，且不替换已有文件。最后一个分块检查合并后的目录树、内容和
`total_files`。如果有效，daemon 会持久记录暂存目录的标识和候选
manifest，在重置时把属己的目标移到一旁，然后用独占重命名安装暂存目录。
它在创建每个 staging 目录之前用随机名称记录一个意图。它在安装之后发布
manifest。如果在重命名之后被中断，重试可以发布所记录的 base，同时把
后续编辑保留为针对该 base 的变更。对于请求的 base 且未重置的属己
快照，在检查 `.circus/.gitignore` 后返回 `READY`。替换属己的快照需要
reset。后台维护至多每小时处理一次过期的属己 staging。它限制每次运行的
条目数和时间，并从其目录游标继续。它会保留可能包含未收集编辑的
rebase 文件。

**收集。** daemon 按 git 比较工作树与索引的方式比较目录与 manifest
（使用 `core.trustctime`，git 的默认行为）：一个常规文件若其大小、修改时间、
inode 变更时间和 inode 都与其条目相等，则未改变且不会被打开；任何其他
文件都会被读取并计算哈希，修改时间不早于 `written_at_ns` 的每个文件也是
如此（racy）。inode 变更时间无人能设置，可捕获修改时间被改回的同等大小
重写。文件系统时钟越过已写入的文件之后才生成 manifest（至多等待 50 毫秒），
因此新快照没有 racy 文件。点文件是普通文件。目录以 `O_NOFOLLOW` 打开；
其他条目在不跟随的情况下被检查，常规文件以 `O_NOFOLLOW|O_NONBLOCK` 打开
并在描述符上再次检查，因此符号链接、FIFO、套接字或设备是一个问题，且
绝不会被打开。该表给出 Ledger 的界限。memory 的收集会强制执行 memory 的
文件和目录树限制。

| 界限 | 超出时 |
| --- | --- |
| 扫描 8192 个目录条目 | 整个快照的一个问题（空路径），`too_large`，无变更，无回退 |
| 128 个目录层级，4096 字节路径 | 该路径上的一个问题 |
| 每个文件 256 KiB，`INDEX.md` 为 `MaxIndexBytes`（读取在超出后一字节处停止） | 关于该文件大小的问题 |
| 4096 个变更，含删除 | 整个快照的一个问题，`too_large`，无变更 |
| 8 MiB 变更内容 | `too_large`；每个变更都有路径、哈希和大小，`known` 已设置，无内容 |
| 1024 个问题 | 按路径顺序的前 1024 个 |

memory 把无效名称、大小写折叠冲突、非常规条目、子目录、超过 64 KiB 的
文件以及无效 UTF-8 报告为问题。超过 200 个文件或 2 MiB 的目录树会产生
一个整个快照的问题和 `too_large`，且没有变更或回退。

无效的 UTF-8 内容或名称，以及含控制字符的名称，也是问题。位于某个问题
路径处或其下的 base 文件不会被报告为已删除。与其 `known` 条目相等的变更
（SHA-256 相同，或两者都已删除）会带有已设置的 `known` 且无内容；`reverted`
列出不再改变且不是问题的已知路径。在 manifest 存在时所生成的每个结果都会
在 `current_base_commit` 中命名其 base commit，因此控制面可以按照变更
所相对的那个 base 来读取它们。

**Rebase。** 如果一次 rebase 的 `base_commit` 已被 manifest 记录，那么它是
由更早一次应答丢失的尝试完成的：快照没有变化时为 `REBASED`，否则为
`STALE`；其编辑绝不会再次应用，因为此后的任何变更（即使是改回某文件
曾收集到的内容）都属于 agent。结果的 `current_base_commit` 在调用结束时
命名 manifest 所记录的 base，适用于存在 manifest 的每种结果：快照处于
请求的 `base_commit` 上时就是它，否则为保留的 base。

否则，`known` 就是控制面已收集并合并的、针对当前 base 的完整变更集。
在做出任何改动之前，daemon 会像收集那样比较快照与其 manifest（只比较
哈希），并要求每个路径处于其已收集状态（其 `known` 变更，或无变更路径的
base 内容），或者，对于带有编辑的路径，处于该编辑的目标状态（其内容，
删除时为空）；每个编辑都必须找到 `expected_sha256`（空：该路径上没有
内容）或其目标。任何其他状态，以及收集会报告的任何问题（符号链接或
其他非常规文件、超过其大小限制的文件、无效 UTF-8、条目过多），都是
`STALE`，且不做任何改动：agent 在合并所依据的收集之后改变了快照，
**STALE 的 rebase 意味着“重新收集”**，合并新出现的内容，并用新的 `known`
发送 rebase。接受编辑的目标，才使同一请求能够完成一个在若干编辑之后
停止的 rebase。

daemon 在应用每个编辑之前会立即再次检查该文件。对于 memory，它在新增
和增大之前执行删除和缩小。这使部分应用的 rebase 保持在 memory 限制之内。
要替换或删除的文件会先被重命名到快照的 staging 目录中。其日志先记录
路径和预期哈希。daemon 对移走的文件计算哈希，在不匹配时将其恢复。新文件
在 staging 中写出并同步，然后仅在无内容存在处安装：Linux 上用
`renameat2(RENAME_NOREPLACE)`，macOS 上用 `renameatx_np(RENAME_EXCL)`，
否则用硬链接（在已存在名称上会失败）加一次 unlink，再否则先检查再执行
普通重命名。因此，agent 在编辑路径上重写、删除或创建的文件绝不会被替换
或移除：rebase 在此处以 `STALE` 停止，之前的编辑保持已应用，旧 manifest
保持不变。下一次收集会报告 agent 的写入（以及已应用的编辑，作为针对
旧 base 的变更）；再次发送同一请求会得到 `STALE`，因为该路径既不处于
已收集状态也不处于其目标状态；基于新收集构建的 rebase 会完成。剩下的
情况是，通过 agent 在文件被移到一旁之前打开的描述符进行的写入落到了
移走的文件中：如果在移走的文件被计算哈希之前发生，它会与该文件一起被
哈希并重命名回去；如果之后发生（在移走的文件被丢弃或替换后的微秒内），它就会
丢失，就像任何对有人正打开的文件进行重命名一样。目录在所有重命名之后
同步一次。

在有一个文件被移到一旁时被杀死的 daemon 会留下日志，下一次收集或 rebase
会先于其他任何事情恢复它，且绝不重建 agent 已移除的目录：

- 路径空闲：文件放回；
- 路径已被占用（被编辑的目标占用，或被 agent 更新的文件或目录占用）：
  若文件持有控制面已经拥有的预期内容，则将其丢弃；其他情况则重命名到
  其旁边，名称为 `<name>.conflict-<first 12 hex digits of its SHA-256>`；
- 途中某个目录已不存在或不再是目录：处理相同，但冲突文件放入仍然存在
  且最近的目录；
- 日志无法读取或解析：文件被放到快照顶层，名为 `recovered.conflict-<…>`。

冲突文件是快照的普通文件：agent 能看到它，下一次收集会将其报告为新增
文件，ledger 校验会把它报告为一个不是决策的文件，供 agent 解决。agent 的
任何内容都不会被丢弃，对于恢复的冲突文件，memory 使用 `.md` 后缀。

最后，daemon 把整个目录读入一个以请求的 `base_commit` 为 base 的新
manifest。该 manifest 必须恰好是合并后的视图（base，然后 `known`，然后
编辑），否则应答为 `STALE`，编辑已应用且保留旧 manifest，这样 agent 在
rebase 运行期间写入的文件会在下次被收集，而不是成为 base 的一部分。
manifest 最后写入：在它之前崩溃会留下旧 manifest，下一次收集会把已应用
的编辑报告为针对旧 base 的变更，再次发送同一个 rebase 即可完成它。

**移除。** daemon 移除属己的快照、属己的 staging 和状态记录。移除遍历会
重新检查目录标识，在不跟随的情况下 unlink 符号链接，并拒绝挂载跨越。结果为
`OUTCOME_REMOVED`，若没有快照、staging 或 manifest 则为 `OUTCOME_ABSENT`。
缺失的 work root 会在其锁下清除快照状态后返回 `OUTCOME_ABSENT`。

**并发与资源。** 每个键状态锁上的非阻塞 `flock` 会把针对同一快照的调用
串行化（持有时为 `BUSY`）。每个 daemon 两种类型合计至多同时运行两个调用。
`EACCES`/`EPERM` 为 `PERMISSION_DENIED`，`ENOSPC`/`EDQUOT` 为 `NO_SPACE`，
途中的符号链接或文件为 `PATH_CONFLICT`，其他为 `IO`。一次收集至多持有
8 MiB 的变更内容，外加一个读缓冲区（256 KiB，读取生成的索引时约 11 MiB）、
manifest 以及变更和问题列表（真实 ledger 为几兆字节；若每个路径都是
4096 字节，界限约为 100 MiB）。一个分块持有其请求（至多 8 MiB 内容，
外加至多约 11 MiB 的生成索引），最后一个分块会逐个读回暂存文件。磁盘上
每个启用的主会话和类型各持有一份仓库副本，连同其 manifest，以及在准备或
重置期间的一份暂存副本。

**远程读取与 memory 索引。** 对于远程文件读取，主会话的快照路径可用作
`ReadRequest.allowed_root`。daemon 应用现有的真实路径包含检查。写入和
编辑调用使用其自身请求的限定。只加载记忆时使用 `skip_git` 跳过[设备 Git 快照](leases.zh.md)。当 `project_context` 提供 `memory_dir` 时，
daemon 只通过描述符读取常规文件 `MEMORY.md`，不跟随符号链接或导入。
对于以 locator 形式给出的属己快照路径，daemon 校验绑定，并通过其记录的
真实 work root 打开快照。一个持久索引把 locator 路径的哈希映射到其所有者
记录。daemon 在创建所有权之前记录该索引，并在删除所有权之后移除它。
无法校验的绑定会产生 `FAILED`。索引读取者共享快照锁，并在调用截止时间
之内为一次独占快照操作等待至多五秒。它返回 `READ`（至多 64 KiB 的原始
UTF-8 字节和一个截断标志）、`ABSENT`（已存在的目录中缺少索引），或
`FAILED`（目录无效或索引不可读）。精确名称检查最多检查 4096 个目录条目，
如果目录超过该界限则报告 `FAILED`。环境文件和指令文件独立于索引结果
返回。

### 控制面

准备会等待项目的 workspace 变为就绪。workspace 就绪通知会使会话入队，
周期性扫描会拾取通知被遗漏的就绪 workspace。

控制面在每个主会话轮次之后收集就绪的快照。成功且无问题的 memory 收集
会在其 base 于仓库锁下仍可 fast-forward 时自动发布整个变更集。随后正常
的 rebase 会更新会话的快照。不能 fast-forward 的 memory 变更集等待
集成者处理。

`Lease.ledger_path` 和 `Lease.memory_path` 标识会话的设备上的就绪快照。
agent 通过 `snapshot_paths_read_only` 接收其主会话的路径。`GetLaunchEnv`
在每次 Claude Code CLI 启动时使用当前设置和快照就绪状态提供生效的
memory 路径。提交 `ProjectContextRequest.memory_dir` 的 worker 必须使用
被寻址设备上最新分配的路径，并持有当前被 fence 的租约。远程 agent 可以
在该设备上把已分配的某个快照用作 `ReadRequest.allowed_root`。daemon 为
限定范围的读取检查真实路径包含。
