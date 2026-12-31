# 术语表

[English](glossary.md) | 中文

代码、协议和这些文档中使用的领域术语，按字母顺序排列。"Code" 指明该术语所在的代码位置；"wire" 指向 [wire/](wire/README.zh.md)（用户侧 API 指向 [web-api.zh.md](web-api.zh.md)）。当同一事物使用两个名称时，条目会说明。

**Agent。** worker 为会话运行的编码 agent；目前只有 Claude Code（`AGENT_KIND_CLAUDE_CODE`）。worker 不随附 agent，并在用户请求时安装它。代码：`proto/circus/v1/agent.proto`、`worker/src/agents`。另见 *worker agent*。

**Agent 会话。** 编排者创建的具名子会话。它在主会话用 `agent_create` 的 `cwd` 指定的已有目录里工作，比如主会话自己的目录，或主会话建好的 worktree；多个 agent 可以共用一个目录。调度器在每次租约时为它选择提供方。主会话给它发消息，并在它的轮次结束或启动失败时收到 `agent_stopped` 备注。Web UI 在主会话页面上方的对话框里以只读方式显示它。

**批准。** 对用户决定的请求，由控制面记录并显示在 Web UI 中。TOOL 审批询问是否允许调用工具。在 Claude Code 中，worker 通过 `canUseTool` 发起审批。回调前被拦下的调用不会触发审批。QUESTION 批准携带模型的 `AskUserQuestion`。待处理的批准没有时限（每个会话最多 32 个）。批准 TOOL 请求会创建一个*授权*和一条重试输入。拒绝时两者都不会创建。代码：`internal/controlplane/sessions` 中的 `RequestApproval`、`worker/src/runner/approvals.ts`；wire："Rejections and field caps"、"User-side API"。

**Attach。** 打开 worker 提示流的 worker 链路操作：它公布容量（`max_sessions`）、SDK 版本和 agent 状态，每个连接最多一次。Offer、Nudge 和其他提示通过其流到达。Wire："Worker link operations"。

**后台任务。** Claude Code 自身在会话的 CLI 内于后台运行的任务（例如带 `run_in_background` 的 Bash）。worker 记录它（`session_bgtasks`），Web UI 列出它并可停止它（`StopBackgroundTask`）。与 *job* 不同，job 是 daemon 进程。代码：`worker/src/runner/bgtasks.ts`；wire："Stopping a background task"。

**Boot。** daemon 或 worker 的一次进程生命周期，由其 Hello 中的 `boot_id` 命名：每个 worker 进程启动一个新的 UUIDv7。worker 最新的 boot 是其当前的 boot；用它连接会释放较旧 boot 的租约。设备答复由 daemon 的 dispatch boot 进行 fence。代码：`internal/controlplane/sessions/doc.go`（"Leases"）、`internal/controlplane/calls/DESIGN.md`；wire："Handshake"、"Hello"。

**已损坏。** 一种会话状态：其 transcript 不完整（镜像失败且无法修复）。用户通过接受历史缺口来恢复它（`RecoverSession`）。Wire："Broken transcripts"、"Recovery"。

**调用。** 一次设备调用：为某个设备提交的工具请求（Bash、Read、Write、Edit 等），由控制面路由，并由 daemon 最多执行一次。其状态为 accepted、dispatched、unknown 和终态 result、offline、lost、rejected 或 cancelled。存储只保留元数据。代码：`internal/controlplane/calls`、`internal/daemon`；wire："Worker link operations"（`SubmitCall`、`CallUpdate`）。

**调用 ID。** 调用的 ID，由其提交者选择（1–128 字节的 `[A-Za-z0-9_-]`）。以相同内容重新提交相同 ID 会附着到现有调用；其他内容为 `CALL_MISMATCH`。代码：`internal/identifier`。

**Changeset。** Ledger 变更的唯一方式：基于主线提交的一组开放的更改，检查后合并或丢弃。每个会话最多有一个开放的 changeset，由其 ledger 快照填充。代码：`proto/circus/v1/ledger.proto` 中的 `LedgerChangesetService`、`internal/ledger`、`cmd/circus/ledger.go`。参见 [ledger.zh.md](features/ledger.zh.md)。

**冷存储。** 空闲会话 transcript 的各个阶段：active（在 SQLite 中）、packed（默认 14 天后移动到 Library 存储后端中压缩的、引用计数的对象）和 cleared（默认 30 天后替换工具输出和内联图片，并清除附件内容）。Web 视图仍在 SQLite 中。代码：`internal/controlplane/coldstorage`。参见 [operations.zh.md](operations.zh.md#会话冷存储)。

**控制面。** circus 服务器（`circus server`）：持有持久状态、提供 Web UI 并接受机器链路的唯一服务。代码：`internal/controlplane`。

**Daemon。** 设备 daemon 程序，`circus daemon`，运行在用户的机器上。它注册的身份是*设备*；"daemon" 命名该程序及其角色（`--role daemon`、`daemon.json`）。代码：`internal/daemon`。

**决策。** 一个 Ledger 条目：一个带有 front matter `number: D<n>` 和标题的 Markdown 文件，按两者命名。changeset 中的新决策使用临时编号 `D?<letters>`，直到合并分配下一个 `D<n>`。代码：`internal/ledger/format.go`。

**开发者模式。** 一个每用户设置，在 Web UI 中显示额外细节，例如带 API 请求的保活尝试。默认关闭。

**设备。** 以 daemon 角色注册的机器：一个具有自己凭据的设备身份（`store.KindDevice`），按用户命名。项目位置、工具调用和附件传输都指明设备。代码：`internal/auth`、`internal/store`。

**注册、加入。** 将一次性注册 token 转换为机器身份及其长期凭据。CLI 命令是 `circus join`；服务器端是 `internal/auth` 中的 `Enroll`。链接 `https://host/join#<token>`（或双角色的 `#<daemonToken>.<workerToken>`）携带 token；token 默认在一小时后过期。加入会替换本机该角色的先前身份，重新加入链接还会替换指定的设备或 worker。在监听模式下，加入会准备一个凭据，由 Web UI 中的*配对*完成。参见 [getting-started.zh.md](getting-started.zh.md)。

**Epoch。** 会话租约的编号，每次新获取都会提升。每个被 fence 的会话操作都指明它；使用旧 epoch 的操作会被 `Fenced` 且不写入任何内容。代码：`internal/store`（`SessionOps`）；wire："Fencing and leases"。

**Fence。** worker 的每个会话操作在与其效果原子地通过检查：(session, epoch, worker, boot, connection) 必须匹配由此连接的 worker 和 boot 持有、绑定到此连接且未过期的租约。不匹配会返回当前 epoch 且不改变任何东西。Wire："Fencing and leases"。

**授权。** 用户批准 TOOL 批准时创建的一次性权限：针对一个工具、设备和匹配键（命令、路径或输入的哈希），仅在收到重试消息的那一轮有效，每个会话最多 32 个。worker 的 PreToolUse hook 仅在 `ConsumeGrant` 消费了匹配的授权时才允许调用运行。不是 *integrator 授权*。代码：`worker/src/runner/approvals.ts`；wire："Operations"（`ConsumeGrant`）。

**输入。** 会话的 agent 应接收到的东西：用户消息、批准重试、问题的答案或*备注*。输入是持久的；worker 用 `TakeInputs` 取走它们。Wire："Inputs and turns"。

**Integrator 授权。** 一个每 worker 开关，在 Web 设备页面上设置，允许该 worker 的凭据合并或丢弃它未打开的 changeset，包括会话的 changeset。代码：`MachineService.SetWorkerGrant`。

**Job。** 由设备工具在 daemon 上启动的后台进程，由会话及其创建调用拥有，在 boot 范围内的序列上具有 running 和 exited 事件。删除会话会停止其 job。与*后台任务*不同。代码：`internal/daemon/jobs`。

**保活（提示缓存保活）。** 一个每会话开关，在会话空闲或等待批准或回答时保持主线程的提示缓存温热：一个短的 fork CLI 在缓存过期前发送一个请求。缓存有两个 TTL 层级，五分钟和一小时（未知层级按五分钟处理）；每个层级有自己的刷新时间和时间限制，从最后一个轮次或从打开开关时开始计算，取较晚者（[operations.zh.md](operations.zh.md#提示缓存保活)）。保活不是活动。代码：`internal/store/keepalive.go`、`worker/src/runner/keepalive.ts`；wire："Prompt-cache keepalive"。

**租约。** worker 运行会话的权利，由一个 worker boot 持有并绑定到一个连接。它存活 60 秒，并在其连接存活时每 20 秒延长；断开的持有者可以恢复它（`ResumeLeases`）直到它过期。每个会话最多一个活跃租约。代码：`internal/controlplane/sessions/doc.go`（"Leases"）；wire："Fencing and leases"。

**Ledger。** 项目的决策记录，每个项目保存为一个裸 Git 仓库，带有生成的 `INDEX.md` 和一个 SQLite 索引。参见 [ledger.zh.md](features/ledger.zh.md)。

**Ledger 快照。** 会话在其设备上对其项目 Ledger 的副本，位于其起始目录中的 `.circus/<session-name>/ledger/`。agent 用普通工具编辑它，控制面在每个轮次后收集它。代码：`internal/controlplane/ledgersnaps`、`internal/daemon/ledgersnap`；wire："Session ledger snapshots"。

**资料空间（Library）、附件。** 资料空间存放每个用户上传的文件和文件夹快照。附件是属于某个主会话的文件或文件夹快照，由用户添加到消息中，或由模型发布，带有编号的版本。在对话中它被引用为 `circus://attachment/<id>`（文件夹中的文件追加其路径，`?v=<n>` 指定版本）。在消息里选用资料空间条目会把它复制进会话，把附件的某个版本存进资料空间则会复制到资料空间。两者都计入用户的存储配额，相同的字节共享一个存储对象。参见 [features/library-attachment.zh.md](features/library-attachment.zh.md)。代码：`internal/controlplane/webapi`（`attachments.go`、`library*.go`）、`internal/objstore`、`proto/circus/v1/library.proto`。

**实时输出。** 前台 Bash 命令到目前为止写出的内容，在命令运行期间显示在它的工具卡片上，命令结束后由结果取代。在 Claude Code 会话里，它是输出的最后 8 KiB，每秒最多刷新两次。它从不保存，也永远不会发给模型。代码：`web/src/lib/session-events/tool-output.ts`；wire：[wire/turns.zh.md](wire/turns.zh.md) 中的 `TOOL_OUTPUT`。参见 [features/live-output.zh.md](features/live-output.zh.md)。

**本地模式、本地会话。** 只在与会话设备同机的 worker 上运行的会话（相同机器 ID、已连接、相同主机 boot、机器不重复），其中 agent 直接运行其原生工具。Claude Code 会话可以携带到特定 worker 的客户端 pin。控制面在创建时设置模式（`SessionConfig.local`）。Wire："Local mode"。

**位置。** 项目的会话运行的地方：一个设备和一个绝对路径，或设备默认目录（*工作区*）的无路径。一个项目最多有 16 个。代码：`internal/store`（`ProjectOps`）。

**机器。** 一台计算机、一个容器内、针对一个 `CIRCUS_INSTANCE` 的一个 OS 用户，注册为一个或两个角色，每个控制面最多一个 daemon 和一个 worker（各自持有单实例锁）。其设备和 worker 身份是分开的，由它报告的机器 ID 关联：OS 机器 ID（或 `CIRCUS_MACHINE_ID`）、uid、容器主机名和实例的哈希，从不用于授权。再次加入一台机器会替换其该角色的先前身份。当一台机器的两个活跃角色报告不同的主机 boot ID（克隆的机器 ID）时，该机器*重复*；此时其上没有 worker 是某设备的本地 worker。机器更新和本地模式按机器工作。Web UI 将其标题为 `<OS user>@<host name>`。代码：`internal/machineid`、`worker/src/machine.ts`。

**模型提供方、提供方。** 两个名称意思相同：用户对模型 API 的凭据，一个带 key 的 API 端点（可选 base URL 和别名模型）或一个 OAuth token，加上可选的自定义环境变量，以及可选的并发会话上限。其机密加密存储。每个 worker 的 agent 使用用户为其选择的提供方，并报告它可用该提供方运行的模型 ID。租约记录提供方和 worker。代码：`internal/store`（`Provider`）、`internal/controlplane/providers`、`proto/circus/v1/provider.proto`；wire："Providers and the launch environment"。

**备注。** 控制面或 worker 而非用户为 agent 写入的输入，例如 ledger 的 `ledger_problems`、`ledger_merged` 和 `ledger_discarded`。Wire："Inputs and turns"、"Worker event payloads"。

**Nudge。** 向租约持有者发出的水平触发提示，表明会话有待处理的工作：原因如 INPUT、APPROVAL、JOB、INTERRUPT、RELEASE、KEEPALIVE 和 BGTASK_STOP。原因在持有者采取行动前保持待处理；Nudge 不携带权威状态。Wire："Hints"。

**Offer。** 一个提示，表明控制面为某个 worker 连接预留了一个会话，该连接随后可以获取其租约。Offer 在短时间间隔内保持预留，之后被撤回。Wire："Hints"（"Scheduling"）。

**Orchestrator（编排者）。** 在创建时通过 `orchestrator` 启用 agent 管理工具和说明的主会话。所有主会话都可通过协作工具查看彼此并联络。定义见 `proto/circus/v1/session.proto`。

**配对。** 完成监听模式凭据：用户在 Web UI 中输入机器的 URL 和打印的配对 token，控制面拨号机器。代码：`internal/controlplane/machinedial`、`internal/machinelistener`。

**权限模式。** 会话的工具审批策略。Claude Code 支持 `auto`（默认）、`default`、`acceptEdits`、`dontAsk` 和 `bypassPermissions`。Codex 支持 `full-access`（默认）、`ask` 和 `auto-review`。主会话切换模式后，Claude Code 从下一次权限检查起生效，Codex 从下一轮起生效。待审批的请求保持不变。Agent 会话始终使用创建时的模式。参见 [security.zh.md](security.zh.md#工具执行)。

**Principal。** 一个经过认证的机器身份，即设备或 worker（`store.PrincipalKind`），由链路认证器返回。`circus doctor` 打印其 ID。代码：`internal/auth`。

**项目。** Web 用户的工作单元：一个名称、一个可选的 Git 仓库 URL 及其位置。会话属于一个项目。代码：`internal/store`（`ProjectOps`）、`proto/circus/v1/project.proto`。

**排队原因。** 待处理工作的会话为何没有租约，显示在 Web UI 中：worker 离线、agent 未安装、没有提供方、模型不可用、提供方机密不可读、提供方已满、worker 已满、存储已满或正在从冷存储恢复。代码：`internal/controlplane/sessions/doc.go`。

**只读。** 一种会话状态：其 transcript 达到存储限制，因此不再接受更多工作。它仍可被读取和删除。Wire："Read-only, deletion and storage pressure"。

**ReleaseIdle。** 一个提示，要求租约持有者提前释放空闲会话，以便排队会话能获得 worker 或提供方槽位。代码：`internal/controlplane/sessions/doc.go`（"Providers and queue reasons"）。

**会话。** 项目位置中的一个 agent 对话，由项目的 Web 用户拥有：其输入、transcript、view event、批准和设置（模型、effort、权限模式）。代码：`internal/controlplane/sessions`、`internal/controlplane/webapi`、`proto/circus/v1/session.proto`。

**超级用户。** 第一个 Web 用户，在首次启动时通过设置链接创建。最多只有一个；它创建一次后无法再次创建。

**标签页面板。** 会话页面右侧、对话旁边的一组标签页。标签页可以显示从消息中打开的资料空间文件和附件、会话的附件列表以及终端；“+”新建一个标签页，在里面选择要打开什么。agent 没有面板。代码：`web/src/components/library/tab-panel.tsx`、`web/src/lib/tab-panel.ts`。参见 [web/docs/design/tab-panel.zh.md](../web/docs/design/tab-panel.zh.md)。

**终端。** 主会话设备上的交互式登录 shell，由设备 daemon 在会话的目录中启动，在会话标签页面板的一个标签页里使用。它属于会话而不属于页面，在被关闭、shell 退出、会话被归档或删除，或者 daemon 停止时结束。每个主会话最多 8 个。circus 不保存它的任何输入或输出，模型也永远看不到它。代码：`proto/circus/v1/terminal.proto`、`internal/controlplane/terminal`、`internal/daemon/terminal`。参见 [features/terminal.zh.md](features/terminal.zh.md)。

**Transcript。** 会话的 Claude Code transcript，由 worker 逐条镜像（`AppendTranscript`）并保存在控制面（SDK 的 SessionStore），因此任何 worker 都可以恢复会话。与会话的*view event*不同，后者由 Web UI 显示。Wire："Transcript append and event retries"、"Persistence marks"。

**轮次。** agent 从接收输入到得出结果的一次运行，由 worker 用 `ReportTurn` 的 STARTED 和 ENDED 报告。CLI 也可以自行启动一个轮次，例如当后台任务结束时。Wire："Inputs and turns"。

**View event。** Web UI 显示会话内容的记录（消息、工具调用、批准、轮次边界、队列和缓存状态），带序列号持久化或仅实时。`WatchSession` 流式传输它们。代码：`web/src/lib/session-events/`；wire："Worker event payloads"、"User-side API"。

**Web 用户。** 控制面的人类账户，通过密码或 OIDC 登录。Web 用户拥有项目、机器、提供方和 Library 条目。代码：`internal/auth`。

**Worker。** 两个含义：`worker/` 中运行会话 agent 的程序，以及机器在 worker 角色中注册的身份（`store.KindWorker`、`worker.json`）。worker 凭据也是 `circus call` 和 `circus ledger` 使用的凭据。代码：`worker/`、`internal/auth`。

**Worker agent。** 一个 worker 上的一个 agent（`store.WorkerAgent`）：worker 对其安装状态的最近报告和用户的意愿（安装、卸载、版本），以及为其选择的模型提供方。代码：`internal/store/agents.go`。

**工作区。** 项目在设备上的默认目录，`~/circus/projects/<project_id>`，由控制面在会话第一个轮次之前创建（并将项目的仓库克隆到其中）。代码：`internal/controlplane/workspaces`、`internal/daemon/workspace`；wire："Workspace preparation"。
