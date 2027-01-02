# daemon 链路操作

[English](daemon-link.md) | 中文

## 前台 Bash 输出

每当有新的 `WatchSession` 流打开时，控制面会为该会话中每个正在运行的前台 Bash 调用发送 `CallOutputWanted`，将 `wanted` 设为 `true`。有人查看会话期间，控制面每次派发新的前台调用后也会立即发送这条消息。最后一个流关闭时，控制面会把剩余调用的 `wanted` 设为 `false`。断开连接后订阅失效。重连时，控制面通过查询返回的 `CallStatus.foreground_bash` 识别仍在前台运行的命令，重新请求输出。

设备守护进程收到请求后立即读取合并标准输出和标准错误的文件，此后每 500 毫秒读取一次。当输出变化或新观察者请求当前输出时，守护进程会发送 `CallOutput`。即使收到重复请求，每条命令每 500 毫秒也最多发送一次报告。两条消息都属于 Data 类，排序键为 `call/<call_id>`。每次报告包含调用 ID、`output` 中末尾最多 8 KiB 的 UTF-8 文本、`total_bytes` 中的总字节数以及 `truncated` 标志。最终结果会取代队列中尚未发送的预览。调用转入后台时也会停止采样。

控制面使用提交时的会话 ID 和工具调用 ID，直接向观察者发布 [TOOL_OUTPUT](turns.zh.md)。控制面会忽略迟到的报告和其他连接发来的报告，既不保存预览或写入日志，也不转发给 worker。

## daemon 链路上的原生 Codex 隧道

控制面为其已认证设备下发 `OpenCodexTunnel` 指令，并标识 worker 和 boot。
daemon 检查设备 ID、隧道 ID 和 manifest，并返回一个带类型的
`CodexTunnelOpenResult`。对于同一版本和 artifact 的多次打开，它会共享
一个已验证的安装，同时至多有两个下载在进行中。registry URL 由 daemon
设置。下载限制为压缩后 512 MiB、解压后 1 GiB 和 4096 个 tar 条目。
daemon 在原子地发布可执行文件和 artifact 标识之前检查 SRI。下载空闲
超时为 60 秒，绝对打开截止时间为 30 分钟。daemon 启动时会清理被中断
安装留下的 staging。缓存命中时会检查可执行文件仍是常规的
可执行文件。过期版本在删除其文件之前会先重命名出缓存。

每个 worker 和设备的组合运行一个 `codex exec-server --listen stdio`。daemon
在清理期间保持进程槽位，并将挂起、活动和保留的槽位限制为每台设备 64
个，单条链路上至多 16 个处于绑定或打开中。执行器继承 daemon 环境，
并在用户主目录中自己的会话里运行。daemon 记录 stderr 并保留其最后
64 KiB。终端关闭会关闭 stdin 并允许两秒退出。在 Linux 上，daemon 的
exec-guard 会收养成为孤儿的后代，包括位于独立会话中的命令。guard 发送
TERM，允许两秒退出，然后杀死并回收剩余后代。在 macOS 上，daemon 在
关闭时向进程组、会话组以及它找到的后代发送信号。在 macOS 上，自我
daemon 化并脱离会话与父进程树的进程可能逃脱。进程退出的关闭会携带
原生信号或退出码，包括零。

daemon 从 stdout 各行移除 LF 和可选的 CR，并在 stdin 上添加一个 LF。
每个 UTF-8 JSON 对象最多可占 64 MiB，并被拆分为至多 192 KiB 的非空
数据分片。`end_of_message` 标记最后一个分片。端到端序列号是连续的，
累积 Ack 覆盖保留的部分输入或已写入 stdin 的完整消息。daemon 至多
保留 8 MiB 或 64 个未确认帧，在窗口上限处停止读取 stdout，并且每个
发出的数据帧需要一个控制面 credit。

daemon 在接纳绑定时为受 credit 的帧预留空间。如果它无法在接收预算
之内解码一个 Open，就通过活性预留之外的隧道控制额度返回一个紧凑
拒绝。worker 链路会为同样的拒绝保留操作的请求 ID。

链路丢失或 `CodexTunnelSuspended` 会给绑定打上 fence 并重置其 credit。
daemon 会把运行中的进程及其流保留两分钟。在安装挂起期间打开会保持
原来的打开截止时间。来自原 worker boot 的带游标重开会收回已确认的帧，
并唤醒因窗口已满而阻塞的 stdout 读取者。它会在新暂存的输出之前重放
剩余帧。一次成功的 Opened 写入或该绑定后续的帧会清除暂停截止时间。
已接受的输入（包括部分消息）在重新绑定后仍然保留。`NO_LEASES` 或
`LEASE_ENDED` 会让进程空闲保留十分钟，若已暂停则较早的暂停截止时间
优先。终端关闭会结束流，之后带游标的重开返回 `STATE_LOST`。

## daemon 链路上的设备查询

`DaemonDownlink.device_query` 独立于设备调用向 daemon 询问只读信息。控制面
为每个查询分配一个新的 `request_id`，并在当前连接上至多跟踪 16 个。
它丢弃不匹配的结果，在取消时或连续 10 秒（搜索为 35 秒）未收到有效结果或预览块时移除请求，并在链路一关闭或被
取代时就使挂起的请求失败。查询没有持久状态、boot ID、重发或去重。

`DaemonUplink.device_query_result` 回显 ID，并携带查询错误或所请求查询
类型的结果。超出 1–128 字节 `[A-Za-z0-9_-]` 的 ID 会得到带空 ID 的
`CODE_INVALID`。缺失或未知的查询类型会得到 `CODE_UNSUPPORTED`。daemon
除搜索外最多并发运行四个设备查询，并对额外的查询以
`CODE_BUSY` 应答。关闭期间，在链路仍可发送时它使用
`CODE_SHUTTING_DOWN`。空或不匹配的结果会使挂起的请求失败。Web API 把
目录选择器、Git 远端查询、会话文件列表、预览和会话 Git 读取限制为每用户合计八个在途请求。文件搜索单独计数，每用户最多同时搜索八个不同的会话，按名称和按内容搜索共用这份额度。

### 会话的 Git 变更

`session_git_status` 和 `session_git_diff` 都要求 `device_query.session_git`。协商的消息或传输容量低于 2.25 MiB 时，控制面在握手时禁用该能力。这个下限可容纳两侧完整文本和首批差异块，也能在 20 条消息内传完 5000 条长路径重命名。daemon 的本地发送队列也需达到该下限才会声明此能力。控制面在 `root` 中提供会话工作目录的绝对路径。`SessionGitStatusQuery` 还携带 `summary_only`，`SessionGitDiffQuery` 还携带相对于仓库的 `path` 和 `side`。两者共用设备的四个查询槽位和五秒时限。这五秒涵盖读取和开始发送每个结果分段。控制面总共等待十秒，取消或超时时发送 `CancelDeviceQuery`。读取超时或取消时，daemon 终止 Git 进程组，跳过尚未开始发送的分段，无需等待套接字写完即可释放槽位。一旦开始写出首帧，链路会在正常写入限制下发完该分段。控制面丢弃迟到或不完整的结果。

结果直接携带 `GetSessionGitStatusResponse` 或 `GetSessionGitDiffResponse`。大结果按顺序发送多条同一请求 ID 和类型的消息，`git_part` 从零开始，逐条加一。除最后一条外均设置 `git_more`。接收端依序追加三组列表或差异块，其余字段只在首条消息出现。缺段、重复、乱序或首段之后携带元数据都会导致请求失败。每条消息受协商的大小上限、4 MiB 查询上限和 8192 个节点的限制。每次读取最多接收 20 条消息，合计最多 42 MiB。发生错误时丢弃已收到的部分。

`CODE_GIT_INVALID_PATH`、`CODE_GIT_UNAVAILABLE`、`CODE_GIT_NOT_REPOSITORY`、`CODE_GIT_PATH_NOT_CHANGED` 和 `CODE_GIT_TIMEOUT` 对应同名的 [Web API 错误原因](../web-api.zh.md#会话的-git-变更)。Git 因仓库所有权拒绝访问时，两种读取均返回 `CODE_GIT_UNSAFE_REPOSITORY`，Web API 返回 `FAILED_PRECONDITION`，原因为 `GIT_UNSAFE_REPOSITORY`。意外的 Git、解析和文件错误使用 `CODE_GIT_IO`，对外返回 `INTERNAL`。Git 诊断信息留在设备上。链路没有写查询。

### 会话文件

浏览器下载和保存使用[附件传输](#daemon-链路上的附件传输)，不占设备查询槽位。

`list_session_files` 和 `preview_session_file` 分别要求 Hello 声明
`device_query.list_session_files` 和 `device_query.preview_session_file`。
二者都携带 `SessionFileQuery`。`root` 是工作目录的绝对路径，`path` 是请求的路径，各最多 4096 个 UTF-8 字节且不含 NUL。空路径表示工作目录。路径中不能有空名称、`.` 或 `..`。

列表只接受相对路径。daemon 从固定的工作目录句柄开始解析。绝对链接可以用控制面给出的根目录路径，也可以用解析后的路径。daemon 按完整的路径分量去掉匹配的前缀。遇到离开根目录的链接时，daemon 在访问目标前先取得外部读取槽位，再由操作系统跟随路径。目标为文件时返回 `CODE_FILES_NOT_DIRECTORY`，目标不存在或链接成环时返回 `CODE_FILES_NOT_FOUND`，权限不足时返回 `CODE_FILES_PERMISSION_DENIED`。

daemon 按 `lstat` 语义检查每个条目本身。对符号链接，设置 `symlink`，把链接原文写入 `link_target`（最多 4096 字节，UTF-8 无效时为空）。在根目录内，daemon 逐个跟随链接，一旦从链接原文判断出路径会离开根目录，就标为 `LINK`，不探测目标，即使后续链接可能指回根目录内。在根目录外的目录里，所有符号链接都标为 `LINK`。一直留在根目录内的链接按目标类型显示，失效、成环或超过 40 个链接时标为 `OTHER`。只有 `FILE` 带 `size_bytes`。

daemon 每批读取 256 个名称，最多读取 20,000 个，按[文件列表顺序](../features/files.zh.md#限制)返回最多 5,000 项。daemon 按此顺序计算 `link_target` 的字节数，每份列表合计最多 2 MiB。某条文本超过剩余额度时，该字段留空，后续条目仍可使用剩余额度。daemon 在一个查询结果中返回一份 `ListSessionFilesResponse`，信封上限为 4 MiB。网关最多等待 10 秒。

预览时，`path` 以 `/` 开头表示设备上的绝对路径，否则相对于 `root`。两种路径都由操作系统跟随符号链接，包括指向工作目录以外的链接。路径中的某一项不存在、链接成环或链条超过操作系统上限时返回 `CODE_FILES_NOT_FOUND`。只读普通文件，目录和特殊文件返回 `CODE_FILES_NOT_REGULAR`。

预览返回一个或多个 `SessionFilePreview`，请求 ID 和文件大小始终相同。Linux 的 procfs 和 sysfs 文件按实际读到的字节数计大小，最多计到该类型上限再加一个字节。每块携带从零开始的字节偏移量和最多 192 KiB 数据。`more` 为真时该块必须满，只有空文件能发送零长度块。daemon 等每块写入套接字后再用同一排序键发送下一块。网关拒绝不连续或重叠的块、变化的文件大小以及超过 20 MiB 的累计数据。网关在内存中组合数据，供 Web API 识别类型。出错、超时或断线时丢弃未完成的预览。每收到一个有效的非末尾块，网关重新等待 10 秒。从查询开始算起满 5 分钟，即使仍有数据到达，预览也会超时。

两种操作的文件系统访问限时 5 秒。阻塞的系统调用在返回前保留槽位。四个设备查询槽位中，所有预览和离开工作目录的列表请求合计最多占三个。预览的每一块写入套接字各有 5 秒限时。失败通过 `DeviceQueryError` 中的 `CODE_FILES_` 系列错误码或通用查询错误返回。

`search_session_files` 和 `search_session_file_contents` 分别要求 Hello 声明 `device_query.search_session_files` 和 `device_query.search_session_file_contents`。每个查询都携带绝对工作目录 `root` 和包含 `session_id` 的 Web API 请求 `request`。daemon 返回一份[搜索响应](../web-api.zh.md#会话文件)或查询错误。模式编译失败时，`CODE_FILES_INVALID_QUERY` 携带 ripgrep 的诊断原文。找不到或无法启动 ripgrep 时返回 `CODE_FILES_SEARCH_UNAVAILABLE`。

搜索不占用设备查询槽位。同一会话的新搜索会停止旧搜索，旧请求返回 `CODE_FILES_SEARCH_SUPERSEDED`。即使额度已满，新搜索也能复用该会话的名额。网关将新搜索加入发送队列后，以旧搜索已被替换为由结束旧请求，复用它在链路 16 个在途查询中占用的名额。daemon 等旧进程退出后才启动新进程。用满 30 秒时，daemon 停止 ripgrep，返回已有结果并设置 `truncated`。网关等待 35 秒。浏览器取消或网关超时时，网关沿原链路发送 `cancel_device_query`，使用原来的 `request_id` 和排序键。daemon 停止对应搜索，不再回复，忽略未知 ID。断线和关机也会停止搜索。

### 目录选择器和 Git 远端

目录列表使用 daemon 用户的主目录解析空路径、`~` 和 `~/...`。其他路径
必须是绝对的。路径必须是有效 UTF-8，至多 4096 字节且不含 NUL。结果
携带词法清理后的路径和父目录，保留路径中的符号链接。在根目录处，
父目录为空。主目录也会进行词法清理。未知、相对或非 UTF-8 的主目录为
空，需要它的路径会返回 `DIRECTORY_ERROR_INVALID_PATH`。

列表包含子目录，以及目标为目录或在探测预算内无法检查的符号链接。
以点开头的名称在请求时包含。不是有效 UTF-8 的名称计入 20000 个原始
条目，但从结果中省略。daemon 按名称的字节序对目录排序，并至多返回
1000 个。它使用一个条目的前瞻，只有存在更多原始条目或在结果上限处
省略了条目时才设置 `truncated`。

路径和文件系统失败携带在 `ListDirectoryResult.error` 中。如果读取所列
目录在五秒后仍未返回，daemon 以 `DIRECTORY_ERROR_TIMEOUT` 回复。
被阻塞的目录读取会占用其查询槽位直到返回，包括跨重连。

读取目录之后，daemon 使用单独的 16 个探测槽位池，尽最大努力检查
符号链接目标和 `.git` 标记。每个查询可以探测到自其开始起两秒，或在
其查询截止时间前一秒，以较早者为准。如果时间耗尽或没有空闲探测槽位，
它返回带有已有标记的列表。未检查的条目得到 `git_repository = false`，
未检查的符号链接保持 `symlink = true`，因此列出的符号链接可能指向
文件，列出它会产生 `DIRECTORY_ERROR_NOT_DIRECTORY`。被阻塞的探测只
占用其探测槽位直到系统调用返回；当一次列表发现所有探测槽位都繁忙时，
daemon 会记录一条警告。在不报告条目类型的文件系统上（某些 FUSE 文件
系统、未启用 ftype 的 XFS），读取目录本身会对每个条目执行 stat，因此
所列目录之下的挂载若挂起，仍可能使列表超时。

如果列表超出链路的大小限制，daemon 报告 `DIRECTORY_ERROR_IO`。
大于一帧的列表使用常规分片。

git remote 查询使用与目录列表相同的路径解析，无效路径为
`GIT_REMOTE_ERROR_INVALID_PATH`。daemon 对路径执行 stat，如果路径缺失
或指向非目录则报告 `GIT_REMOTE_ERROR_NOT_FOUND`。它运行
`git -C <path> rev-parse --git-dir` 来定位仓库（包括裸仓库），然后运行
`git -C <path> remote get-url origin`，在应用 Git 的 `url.*.insteadOf`
规则后获得 fetch URL。缺少仓库或 origin 分别报告
`GIT_REMOTE_ERROR_NOT_REPOSITORY` 或 `GIT_REMOTE_ERROR_NO_ORIGIN`。缺少
可执行文件报告 `GIT_REMOTE_ERROR_GIT_UNAVAILABLE`。

两个命令都在没有 shell 或提示的情况下运行。它们与路径解析和 stat
共享五秒预算，stdout 和 stderr 各有独立的 64 KiB 上限。如果预算到期，
daemon 报告 `GIT_REMOTE_ERROR_TIMEOUT`，并在超时或取消时杀死子进程组。
查询会占用其槽位直到 stat 返回且 daemon 回收其子进程。daemon 会再等待
至多一秒，让外部收养者回收任何残留的已杀死组成员。结果携带修剪后的
URL，至多 2048 个 UTF-8 字节。scheme URL 会移除密码，HTTP(S) 和
FTP(S) URL 会移除所有 userinfo。SCP 风格的 URL 保留其用户。修剪后为
空的 URL 或字面量 `origin` 为 `GIT_REMOTE_ERROR_NO_ORIGIN`。存疑所有权
拒绝、无效 URL 输出或其他意外失败为 `GIT_REMOTE_ERROR_FAILED`，详细
信息在 daemon 日志中。

Go 发送方细节，仅供参考（`Link.next`）：每个调度轮次至多写出一个符合
条件的控制帧，然后一个小业务帧，然后至多
`min(2, max_in_flight_messages)` 个分片，在已开始的大消息之间轮转。
已开始的分片控制消息像任何大消息一样轮转。只要发送方遵守
[类别与排序键](transport.zh.md#类别与排序键)和[分片](transport.zh.md#分片)的
规则，它就是符合规范的；此轮次结构并非必需。

## daemon 链路上的直接文件指令

`raw_file` 在允许的根之下读或写一个绝对路径。`scan_native_memory` 读取
所选项目位置的 native memory。两者都使用新的请求 ID，并在同一连接上
返回一个结果。控制面忽略迟到的结果，在断开时或 60 秒后使挂起的指令
失败，且不发送重放。daemon 在链路读取器之外运行文件系统工作。

扫描会在设备上解析存储的绝对位置路径。Git 会找到其 checkout 和主工作
树，包括从子目录或链接的 worktree 找到。daemon 把 ASCII 字母数字之外的
每个 UTF-16 代码单元映射为连字符。超过 200 个字符的键保留前 200 个，
并附加一个连字符和 Claude Code 对原始路径的 base-36 哈希。daemon 跟随
路径中的符号链接到达 `$HOME/.claude/projects/<key>/memory/`，并相对于
目录描述符打开其条目。它忽略子目录，跳过符号链接条目，并在读取之前
检查已打开的文件描述符。第一个适用的跳过原因是：非常规文件、无效
名称、ASCII 大小写折叠冲突、超过 64 KiB，或无效 UTF-8。被跳过的名称
会把无效字节转义为 `\xNN`。两个列表都按原始字节序。

在检查或打开期间消失的条目会被排除。不可读的目录和其他文件 I/O 失败
会拒绝整个扫描。daemon 在非目录条目数首次超过 200 时停止枚举，并返回
`OVER_LIMIT`，附带该计数、零字节计数和无列表。已接受字节超过 2 MiB
也返回 `OVER_LIMIT`，并附带条目数和已接受字节数。一个 daemon 上可以
并发运行两个扫描。超出的指令收到 `BUSY`，可用新的 ID 重试。

## daemon 链路上的附件传输

控制面解析会话的设备及起始目录，不受当前 shell 目录变化的影响，然后在该用户当前设备连接上
发送 `AttachmentTransfer{transfer_id, session_id, cwd, op}`。正是这条连接
拥有其传输 ID。下载和上传共享两个活动槽位。设备检查（`Scan` 和
`Prepare`）共享四个活动槽位。worker 指令按类别各自排队，先到先处理。一次 scan 读取
元数据并返回一个扫描指纹。`Prepare` 在第一次轮次之前使 `.circus/`
就绪，包括其 Git ignore 和本地输出目录。

worker 下载使用 `ListFolder` 获取文件夹的布局、文件大小和 SHA-256 摘要。它用
`ReadChunk` 请求缺失的内容。文件条目在第一个分块回复中提供其元数据。
daemon 在目标树之外暂存写入，校验大小和 SHA-256，并以 0400 模式把
文件安装到 `<cwd>/.circus/attachments/<id>/v<version>/<name>` 下。daemon 复用记录摘要、大小、
修改时间、变更时间和 inode 都匹配的副本。已缓存的文件夹文件只需要其
列表条目。daemon 在暂存内容之前预留剩余的写入字节。它使目标卷至少
保留 1 GiB 和 5% 的空闲空间。它在写入之前检查该卷上的名称，并修剪
所请求文件夹或子树中未列出的条目。

浏览器下载和保存使用 `TakeFile{path}`，`cwd` 为会话工作目录，无需 worker 租约。每条链路的两个传输槽位中，浏览器最多占一个。worker 可以使用两个，满时按先后顺序排队。已有浏览器传输或两个槽位都被占用时，新的浏览器传输请求立即返回 `FILES_BUSY`。取消的浏览器传输仍占用槽位，直到 daemon 确认取消或链路断开。跨连接计算，整个设备最多同时执行两次浏览器文件读取。阻塞的文件系统调用在重连后仍占用读取名额，直到调用返回。名额已满时 daemon 返回 `BUSY`，浏览器收到 `FILES_BUSY`。

daemon 接受规范的绝对路径或相对于工作目录的路径，跟随所有符号链接（包括路径末段和指向工作目录外的链接）打开可读的普通文件。它发送 `BeginUpload`，类型为 `FILE`，数量为 1，大小最多 2 GiB。为确定 Linux 的 procfs 和 sysfs 文件的长度，daemon 先在状态目录中创建快照。临时文件打开后立即从目录中移除，操作结束时无论成败都会关闭。超过 64 MiB 返回 `TOO_LARGE`，浏览器收到 `FILES_TOO_LARGE`。随后按顺序发送 `WriteChunk`，路径为空，偏移从零开始。接收方确认写入之后，daemon 才读取下一块。空文件无需分块。

daemon 检查已打开文件的大小和修改时间，成功返回 `Taken`，有变化返回 `CHANGED`。只有收到 `Taken`，控制面才会新建用户附件或发送 HTTP 的最后一块数据。

模型上传路径须位于会话起始目录内。daemon 拒绝末段为符号链接的路径，在扫描、重新打开文件和提交前检查解析后的路径。模型如需上传目录外的文件，必须先把它复制到目录内。Bash 仍按自身权限规则执行。

模型上传时，daemon 校验扫描时的指纹，然后发送 `BeginUpload`、每文件夹
至多 1000 个 `DeclareFiles` 条目的批次，以及顺序的 `WriteChunk` 请求。
它在读取期间检查文件标识，并在每次 `CommitUpload` 尝试之前重复遍历。
在 commit 返回 `LIMIT` 之后，daemon 在下一次遍历之前从 250 毫秒退避到
至多 5 秒。scan 和 upload 仅当会话自己的 `<cwd>/.circus` 位于所选路径
之下时才跳过它。调用者可以选择 `.circus` 本身或其下的路径，例如
`.circus/local/report.pdf`。控制面按用户的存储配额预留字节，
校验 manifest 和偏移，发布对象，并创建模型附件或追加一个版本。
对活动传输重复一次成功的 commit 会返回同一条目。未完成的上传过多返回
`USER_LIMIT`。存储和条目数限制返回 `QUOTA`。

每个指令、请求、回复、取消和结果都适配一帧。一个分块携带至多 192 KiB
内容。daemon 每次传输保持一个在途请求，并在有界退避下重试 `LIMIT`。
当本地工作在请求之间取得进展时，daemon 在 20 秒内发送 `Progress`。
当一次下载等待另一个传输写入同一副本时，写入传输的进度也计入。只有实际进展才会重置 60 秒停滞计时器，被拒绝的请求不会续期。每个请求累计退避不超过 30 秒。控制面在接收循环之外处理请求，
每条 daemon 链路有四个槽位。槽位在其回复的套接字写入期间保持占用。
槽位或上传接收预算耗尽会不等待地返回 `LIMIT`。传输的排序键是
`attachment/<transfer_id>`，包括通过请求 ID 与请求配对的回复。两个写入方
在两者都有可处理工作时，每八个普通业务帧服务一个附件帧。心跳和
小调用确认享有最优先的服务。

daemon 在活动连接上为每个已接受的指令发送一个终态
`AttachmentTransferResult`。`CancelAttachmentTransfer` 中断工作并释放临时
文件，之后针对该传输的请求会收到 `Ended`。浏览器请求结束时，控制面会取消对应的传输。租约丢失、worker 断开或显式取消时，控制面会取消对应的 worker 传输。断开后不续传。模型上传在提交前结束时会释放预留。

连续 60 秒没有进展，worker 收到 `DEVICE_UNAVAILABLE`，浏览器收到 `FILES_TIMEOUT`。daemon 断开时，worker 收到 `DEVICE_UNAVAILABLE`，浏览器收到 `FILES_DEVICE_OFFLINE`。这两种情况下，保存 RPC 都返回 `UNAVAILABLE`。下载正文的第一个字节发出前，服务器返回 HTTP 503，并在 `Circus-Error-Reason` 中给出原因。第一个字节发出后，服务器中断下载流。worker 显式取消时返回 `CANCELED`。

## 机器更新

UpdateMachine{update_id = 1, version = 2} 要求声明了 `machine_update`
的角色为其整台机器运行 `circus update`：daemon 运行自己的可执行文件，
worker 运行 `CIRCUS_BIN`（或 PATH 上的 `circus`），作为拥有自己进程组的
子进程，使用服务的环境。`update_id` 是 1-128 字节的 `[A-Za-z0-9_-]`，
命名该次尝试；`version` 是预期版本，信息性。它在 daemon 链路上是
`DaemonDownlink.update_machine`（16），在 worker 链路的 Attach 流上是
`WorkerEvent.update_machine`（6）；其他 WorkerEvent 字段是 offer 1、
nudge 2、lease_revoked 3、release_idle 4 和 agents_wanted 5。与
WorkerEvent 提示不同，它是一次性命令：不持久化、不确认、不合并、
不重复，也不在重连后重发。一个角色至多运行一个这样的子进程：在一个
运行期间到达的命令会被忽略，下一个会在该子进程结束后立即被采用。
角色在 4 分 30 秒后杀死子进程的进程组，并在子进程退出后杀死它留在
其组中的任何东西；它自己在关闭时不会停止该子进程（该关闭通常正是
命令所要求的重启）。成功时角色不报告任何内容：服务管理器重启服务，
而当该机器上的某个角色以至少目标版本连接时，更新即完成。在非零退出、
启动失败或截止时间到达时，它发送 UpdateFailed{update_id, error}
（`DaemonUplink.update_failed`，或 `WorkerUplink.update_failed`，应答方式如
[Worker 链路操作](worker-link.zh.md#worker-链路操作)），附带命令输出的尾部，至多 2048 字节。
在两条链路上，控制面会保留较长错误的最后 2048 字节，并移除除换行和
制表符之外的控制字符；它会忽略未指出报告者机器正在运行的尝试的报告
（UpdateFailed{update_id = 1, error = 2}）。如果机器的每个角色都已报告
至少目标版本，则失败报告或开始后 5 分钟的截止时间会改为判定更新已
完成；否则报告会使其失败，而截止时间会以超时使其失败。

## 工作区准备

没有路径的项目位置使用设备的默认目录 `~/circus/projects/<project_id>`，
即项目的 **workspace**。两个设备调用管理它：`PrepareWorkspaceRequest`
（`DeviceCall.prepare_workspace`）创建它、把项目仓库克隆到其中，或接受
现有内容；`RemoveWorkspaceRequest`（`DeviceCall.remove_workspace`）删除
它。只有控制面会发送默认 workspace 调用，`session_id` 形如
`workspace-<workspace_id>`（没有任何会话使用它），且只发送给在其当前
Hello 中声明了 `device_call.prepare_workspace` 或
`device_call.remove_workspace` 的 daemon。结果携带
`DeviceResult.prepare_workspace` 或 `DeviceResult.remove_workspace`；
`output` 持有一行人类可读文本，`is_error` 与 `OUTCOME_FAILED` 匹配。
daemon 失败仍为 `DaemonFault`。

创建 agent 时，控制面单独调用 `DeviceCall.check_directory`。如果 `cwd` 是相对路径，daemon 会以 `start_directory` 为基准解析。它会跟随符号链接，确认目标存在且是目录，在 `DeviceResult.check_directory` 中返回绝对路径或错误原因。这个调用不执行 Git 命令，也不创建文件。

启动主会话时，`AttachmentTransfer.Prepare.setup_script` 携带项目脚本。在 Git 仓库中，daemon 原子替换 `<git top>/.circus/worktree-setup.sh`，通过 `Prepared.setup_path` 返回绝对路径。空脚本会移除文件。仓库外跳过写入。这两种情况都返回空路径。启动 agent 或重试附件操作时省略该字段，保留已有脚本。准备起始目录和安装脚本相互独立，分别由 `Prepared.workspace_error` 和 `Prepared.setup_error` 报告错误。即使子目录里的 `.circus/` 不可用，仍可更新仓库根目录下的脚本。

### Daemon

**路径。** 两个调用都像 `ListDirectoryQuery.path` 那样解析 `path`
（`~/` 和绝对路径，有效 UTF-8，至多 4096 字节，无 NUL）；`""`、单独的
`~`、根目录以及其他任何内容都是 `WORKSPACE_ERROR_INVALID_REQUEST`。
当主目录未设置、为相对路径或不是 UTF-8 时，`~/` 路径为
`WORKSPACE_ERROR_HOME_UNKNOWN`。只要能够解析，结果就携带词法清理后的
绝对路径（符号链接不解析）。Windows daemon 应答
`WORKSPACE_ERROR_UNSUPPORTED_OS`。

**准备。** `repo_url` 至多 2048 字节 UTF-8，不含控制字符，不以 `-`
开头，且必须是一个能定位其凭据的 URL（否则为 `INVALID_REQUEST`）。
daemon：

1. 创建父目录（模式 0755）。途中的非目录为 `PATH_CONFLICT`；
   `EACCES`/`EPERM` 为 `PERMISSION_DENIED`；
2. 对 `<parent>/.<name>.circus-lock` 获取非阻塞 `flock`。如果它已被
   持有（本 daemon 或设备上的另一个 daemon 中另一次准备或移除），应答
   为 `BUSY`。daemon 死亡时内核会释放该锁；正常释放也会删除该文件；
3. 在持有锁时，删除 `<parent>/.<name>.circus-partial-<hex>`（恰好 16 个
   小写十六进制数字，即克隆得到的后缀），也就是已死亡尝试留下的隐藏
   克隆，使用 **移除** 中描述的移除遍历。不匹配其他名称，因此锁文件
   以及名称以 `<name>.circus-partial-` 开头的工作区的克隆都不匹配。
   如果这未能在调用截止时间之前完成，应答为 `BUSY`；下一次尝试继续；
4. 对目标执行操作。指向目录的符号链接会先被解析；克隆和重命名随后在
   真实目录旁边进行，同样在其锁之下，且符号链接保持不变：

| 目标 | `repo_url` 为空 | 设置了 `repo_url` |
| --- | --- | --- |
| 不存在 | 创建它 → `READY`/`CREATED` | 克隆 → `READY`/`CLONED` |
| 文件、特殊文件、悬空符号链接 | `PATH_CONFLICT` | `PATH_CONFLICT` |
| 空目录 | `READY`/`USED_EMPTY` | 克隆，替换空目录 → `READY`/`CLONED` |
| 非空；`git rev-parse --show-toplevel` 就是目标本身；origin 是同一远端 | `NOT_EMPTY` | `READY`/`USED_REPOSITORY` |
| 非空仓库根，且 origin 是另一个或没有 | `NOT_EMPTY` | `REMOTE_MISMATCH`，`error_detail` = 现有 origin（已净化；没有则为空） |
| 其他任何非空内容，包括外层仓库的子目录 | `NOT_EMPTY` | `NOT_EMPTY` |

daemon 绝不修改目标的现有内容。克隆会运行
`git clone --progress -- <repo_url> <parent>/.<name>.circus-partial-<hex>`
（完整克隆），并仅在完成后把结果重命名到目标上，因此目标处同一远端的
仓库始终是一个已完成的克隆。如果重命名发现目标不再为空，应答为
`NOT_EMPTY`；那里是非目录则为 `PATH_CONFLICT`。重复一次成功的准备会
报告 `READY`，且不做任何改动。

**同一远端。** origin 和 `repo_url` 都会经过
`git -C <target> ls-remote --get-url`，它会在不访问网络的情况下应用
`url.*.insteadOf`。比较结果之前会修剪空白、末尾 `/` 和一个 `.git`
后缀，把 scheme 和主机转为小写，丢弃密码（HTTP(S) 和 FTP(S) 的所有
userinfo）和默认端口，把 `[user@]host:path` 读作
`ssh://[user@]host/path`，把 `file:///path` 读作 `/path`。

**git。** git 在 Bash 命令所得环境的 `PATH` 上查找（捕获的登录 shell
导出，因此凭据助手和 `SSH_AUTH_SOCK` 像在 Bash 中一样工作）；找不到，
或文件不可执行，则为 `GIT_UNAVAILABLE`（其他启动失败，例如父目录在此
期间被移除，为 `IO`）。它运行时没有 shell，处于自己的会话和进程组中，
stdin 指向空设备，不带 `git rev-parse --local-env-vars` 的定位仓库变量，
不带跟踪（`GIT_TRACE*`、`GIT_CURL_VERBOSE`、`GIT_REDACT_COOKIES`），不带
任何可能打开图形提示的内容（`SSH_ASKPASS`、`DISPLAY`、
`WAYLAND_DISPLAY`），并设置 `GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`、
`LC_ALL=C`、`GCM_INTERACTIVE=never`、空的 `GIT_ASKPASS`（这也会阻止 git
使用 `core.askPass` 或 `SSH_ASKPASS`）以及 `SSH_ASKPASS_REQUIRE=never`。
因此，请求凭据的提示会使克隆失败（`CLONE_FAILED`），而不是等待。在
Linux 上，daemon 死亡时 git 会收到 `SIGKILL`（`PR_SET_PDEATHSIG`）；在
没有此类信号的 macOS 上，git 会比崩溃的 daemon 存活更久，直到自行
结束，下一次尝试会在锁下删除其隐藏目录。收集该环境算作工具准备
（Bash 准备预算），不计入 `timeout_ms`。git 退出时，其进程组会被杀死
并回收。非零的克隆退出为 `CLONE_FAILED`，如果 git 报告了
`No space left on device` 或 `Disk quota exceeded`，则为 `NO_SPACE`
（daemon 自身文件操作产生的 `ENOSPC`/`EDQUOT` 也是 `NO_SPACE`）；
`error_detail` 携带 git stderr 的末尾：进度行折叠为其最后状态，最后
16 行，至多 1024 字节的有效 UTF-8。其他文件系统失败为 `IO`，详细信息
仅在 daemon 日志中。

**后台。** 控制面发送 `timeout_ms` = 120000。如果克隆在截止时间仍在
运行，daemon 会把它转为调用所属会话的一个 job（`JobEvent`，命令
`git clone <sanitized URL>`；其 `output_path` 为空，因为 git 的 stderr
不保存在文件中），并以 `job_id` 应答 `OUTCOME_IN_BACKGROUND`。该 job
可以再运行两小时；之后其进程组被杀死（TERM，两秒后 KILL），其结果为
`TIMEOUT`。当 workspace 就绪时它以退出码 0 结束为 `EXITED`，失败时为
1，被停止或过期时为 `KILLED`。该会话的 `StopSessionJobs`（以及 daemon
关闭）会以结果 `CANCELLED` 停止它。

daemon 会把已完成 job 的结构化结果保留 30 分钟。一次携带
`resume_job_id` 且命名了同一会话和路径的 job 的调用：

- 运行中：等待它直到本次调用的截止时间，然后应答其结果；若它仍在
  运行，则应答 `IN_BACKGROUND` 和同一个 `job_id`；取消本次调用会停止
  该 job（`CANCELLED`）；
- 已完成并保留：立即应答保留的结果；
- 未知（属于其他会话或路径、重启、保留过期）：像 `resume_job_id` 为空
  一样进行准备。

前台准备的 `CancelCall` 会杀死克隆的进程组并应答 `CANCELLED`。被停止
的克隆的隐藏目录会在应答之后、仍在锁下被删除，因此快速重试可能看到
`BUSY`。

**限制。** 每个 daemon 至多运行两个准备，前台和后台合计；更多则为
`BUSY`（可重试，与被持有的锁一样）。每个 git 输出流至多捕获 64 KiB
（stderr 保留其末尾）。

**凭据。** `repo_url` 按原样传给 git，因为它可能携带克隆所需的凭据；
与手动克隆一样，它存储在克隆的 `.git/config` 中，并可在设备的进程
列表中看到。除此之外它绝不离开设备：结果、job 命令和 daemon 日志只在
移除密码（HTTP(S) 和 FTP(S) 的所有 userinfo）并把查询串替换为
`?[redacted]` 后才携带它。git 的 stderr 中每个 `repo_url` 出现处都会
替换为净化形式，然后每个剩余的 `scheme://user:password@`（包括密码中
的引号）和每个 scheme URL 的查询串都以相同方式脱敏，之后才裁剪到大小；
如果捕获丢失了开头，则先丢弃第一行（可能是不完整的）。
`REMOTE_MISMATCH` 细节中现有的 origin 也适用相同处理。

**移除。** `RemoveWorkspaceRequest` 仅限前台，并在调用截止时间停止
（控制面发送 30 秒）。daemon 只接受真实目录（不是符号链接），其路径
恰好为 `<home>/circus/projects/<name>`，其中 `<name>` 是单个非隐藏路径
元素，`circus` 和 `projects` 都不是符号链接，且该目录不是挂载点；其他
任何情况都拒绝（`REFUSED`）。符号链接的主目录会先被解析。它获取准备
的锁（被持有时为 `BUSY`），不存在任何内容时应答 `OUTCOME_ABSENT`，并
在 `/proc/self/mountinfo` 列出该目录之下的挂载点时（Linux）在删除任何
内容之前拒绝。然后它移除该工作区残留的隐藏克隆，并通过目录描述符
删除目录树：每个目录都相对于其已打开的父目录打开，且被读取的描述符
正是被检查过的那个，因此任何检查都无法被竞争绕过。在 Linux 上打开
使用 `openat2(RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)`，它会拒绝符号
链接以及踏入任何挂载（包括同一文件系统上的 bind mount）；没有
`openat2` 的内核（5.6 之前）会得到 `REFUSED`，而不是更弱的检查（隐藏
克隆由 daemon 自己创建，在那里回退到 macOS 规则）。在 macOS 上打开
使用 `O_NOFOLLOW`，且目录必须具有其父目录的 `st_dev`；这覆盖了 macOS
的挂载（卷、磁盘映像、网络和 FUSE 文件系统），因为它没有 bind mount。
内部的符号链接和其他非目录会被 unlink，绝不跟随。遍历本身发现的挂载
会使其停止：若尚未移除任何内容则为 `REFUSED`，否则为 `IO`。daemon
用户拥有的只读目录在清空之前会被设为可写；如果移除停止，它留下的
目录保持其原始模式。正在被清空时又被写入者填满的目录会再次清空，至多
三次，之后移除以 `IO` 失败。`EACCES`/`EPERM` 为 `PERMISSION_DENIED`，
其他为 `IO`；如果截止时间或取消使其停止，结果为 `FAILED`/`IO`。移除
是失败安全的：它在第一个错误处停止，`error_detail`（至多 1024 字节）
说明什么失败了、之前移除了多少条目，以及其余内容仍留在目录中。

### 控制面

每个项目和设备至多有一个默认 workspace。位于默认位置的会话在需要时
创建该行。位于显式路径的会话使用现有的调度路径。从项目中移除位置会
保留其 workspace 和会话。

| 状态 | 控制面行为 |
| --- | --- |
| PENDING | 等待设备连接、准备特性、空闲准备槽位，或重试退避结束。 |
| PREPARING | 运行设备调用，或在该设备上跟踪一个后台 job。 |
| READY | 持有绝对目录和所采取的动作。该行是最终的，包括在项目仓库 URL 变更之后。 |
| FAILED | 持有结构化错误。RetryWorkspace 或在该默认位置创建的另一会话会重新开始准备。 |

workspace 会话可以立即接受输入。它按普通会话规则保持 IDLE 或 QUEUED。
在其 workspace 变为 READY 之前，排队的会话得不到 Offer，AcquireLease
会拒绝它。READY 事务为现有会话存储绝对的 main 线程 cwd，并追加它们的
工作区事件。daemon 的 READY 路径必须是绝对的、词法干净的，并以
`/circus/projects/<project_id>` 结尾。无效路径会使准备以 DAEMON_FAULT
失败。提交之后，调度器会唤醒每个可写会话。新会话直接使用存储的绝对
路径。

项目所有者以合成的 `workspace-<workspace_id>` 作为 `session_id` 发起
无租约的设备调用。workspace 操作仅限控制面。准备使用带默认路径和
`timeout_ms = 120000` 的 `PrepareWorkspaceRequest`。控制面在当前 daemon
连接上检查 `device_call.prepare_workspace`。Windows 设备会在不发起调用
的情况下以 UNSUPPORTED_OS 失败。已撤销的设备以 DEVICE_REVOKED 失败。

控制面在提交之前提交每个调用 ID 及其请求快照。恢复流程可以重新提交
完全相同的请求，以附加到该调用或获取其保留的结果。前台调用转为 job
之后，控制面会保留 job ID、派发 boot 和注册时间。job 的终态通知或一次
扫描会以新的调用 ID 和 `resume_job_id` 启动后续调用。缺失的 job 记录
从记录其 ID 时起获得 2 小时 32 分钟，覆盖执行和结果保留。每次尝试至多
因缺失记录过期而发送一次后续调用。第二个缺失记录获得自己的完整窗口，
然后以 TIMEOUT 失败。该界限在控制面重启后仍然有效。

丢失的调用、缺失的保留结果或丢失的 job 会启动一次新的尝试。连续第
三次丢失以 INTERRUPTED 失败。连续可重试失败会退避 5 秒乘以 2 的
（连续中每个先前失败）次方，上限为 5 分钟。READY、手动重试，以及非
退避等待之后的成功准备准入会重置计数器。转入后台 job 也会重置它。
TOOL_UNAVAILABLE 会等待新的 daemon 连接。后台工作能在会话删除后存活，
因为真实会话和合成调用会话的 ID 不同。

每台设备至多两个、每个用户四个、全局 64 个 workspace 同时准备，包括
后台 job 中的准备。每个正在准备的 workspace 有一个 runner 和至多一个
订阅。释放槽位会促使因并发限制而排队的 workspace 进行另一次尝试。
设备连接和 job 结束通知会触发恢复。扫描每 30 秒运行一次，至多读取
1,000 个活动行。终态调用在当前 write-ahead 引用消失后分块修剪，包括在
项目删除之后。

KIND_WORKSPACE 为每个可写 workspace 会话记录状态变化。当状态保持
不变时，等待原因或 `WorkspaceStatus.background` 的变化是临时的，seq
为 0。每次 workspace 变化都会推进以 Unix 毫秒计的 `updated_at`。
`WorkspaceStatus.updated_at_unix_ms` 报告该值。如果时钟尚未越过它，该值
增加 1 毫秒。工作区事件的 `ts_unix_ms` 等于所报告的版本时间。移动草稿时，
事件记录目标工作区的当前版本，时间可能早于原工作区的最后一次更新。
移到显式路径时，事件以移动时间记录 `{"state":"none"}`。控制面在发送
已排队的临时通知前会核对当前工作区。工作区事件本身不会更新会话活动时间。载荷是至多
4 KiB 的 JSON，并使用小写的 workspace 枚举名。workspace 状态和事件会
脱敏仓库凭据。RetryWorkspace 重置失败的 workspace 以及两个重试计数器。
它对 PENDING、PREPARING 和 READY 返回当前状态，也接受只读 workspace
会话。

项目删除会请求路由器取消活动准备并停止合成会话的 job。对于所请求的
具有 READY workspace 的设备，控制面会向每个声明了
`device_call.remove_workspace` 的在线设备发送一个无租约的
`RemoveWorkspaceRequest`。调用并行运行，共享 30 秒预算，每个调用
`timeout_ms = 30000`。项目级联在收到响应或截止时间之后继续。超时的
移除报告为 KEPT，表示控制面未收到确认。移除不会重试。workspace 记录
随项目级联删除。

## 交互式终端

收到 Welcome 后，daemon 发送 `TerminalReport`，包含进程标识、存活的 `TerminalRecord` 记录和待确认的退出状态。记录包含终端 ID、会话 ID、标题、shell、创建时间、大小、可达性和最初的客户端请求 ID。控制面核对会话归属、设备和状态后接纳记录。对已标记关闭、会话已归档或已删除的终端，控制面要求强制关闭。同一进程报告中缺少的终端按正常退出处理。如果进程标识改变，缺少的终端按 `REASON_DAEMON_EXITED` 结束，并为设备生成一条通知。`TerminalExit` 报告 shell 退出或关闭完成。收到 `terminal_forget_exit` 确认后，daemon 就可以丢弃这条退出状态。

`TerminalCheck` 携带请求 ID 和同一会话中最多八个存活终端的 ID。daemon 和非强制关闭时一样检查前台进程组，通过 `TerminalResult.busy_terminal_ids` 返回忙碌的终端。检查不会结束 shell，也不会取消启动。链路断开时终端保持打开，控制面将其状态报告为未知。

`TerminalOpen` 携带终端记录、会话工作目录 `cwd` 和请求指定的 `directory`。后者为空时使用 `cwd`。daemon 从 `cwd` 解析相对路径，直接使用绝对路径。两种形式都会跟随符号链接，包括指向 `cwd` 以外的链接。如果 shell 无法在该目录启动，`TerminalResult.error` 会带回设备的错误信息。该目录只在启动时使用。

`TerminalStop` 提供强制关闭标志和请求 ID。两种指令都用 `TerminalResult` 应答，打开时用终端 ID 作为请求 ID。应答携带已启动的终端、启动错误或忙碌标志。大小或标题变化时，`terminal_state` 携带完整终端信息。`TerminalInput` 和 `TerminalResize` 直接下发给 daemon。下行队列和 daemon 分别为每个终端最多保留 1 MiB 待写输入。放不下的输入消息会被丢弃，链路和其他终端继续运行。daemon 允许同时启动 4 个终端，查找和启动 shell 共享 10 秒时限。自然退出时，daemon 读完伪终端，最多再给各订阅 500 毫秒在窗口内发送数据。退出事件排在该终端已排队的输出之后。

`TerminalWatch` 为一个页面建立订阅，包含独立的订阅 ID、续传偏移量和上次确认位置。`TerminalConsumed` 推进窗口，`TerminalUnwatch` 释放订阅。每个 `TerminalFrame` 携带订阅 ID、最多 32 KiB 的输出、字节偏移量和重置标志。小块输出从读到首字节开始合并 1 毫秒，满帧间隔 6 毫秒。每个订阅最多有一帧正在等待写入套接字。256 KiB 窗口满后暂停发送，daemon 继续把输出读入 1 MiB 的环形缓冲区。发生缺口时，从保留的最早字节开始重置。重连后从已为页面排队的最后一个字节之后续传，保留尚未确认的额度。`TerminalFrame` 和 `TerminalWatch` 的 `replay_pending` 标志让重连后的订阅在追上实时输出时仍能触发重绘。只有一行的终端会临时扩大到两行再恢复。链路不再额外缓存回放数据。
