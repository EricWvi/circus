# 架构

[English](architecture.md) | 中文

请先阅读本页。它列出了各个组件，说明了什么运行在哪里、谁信任谁，跟踪一个会话从浏览器到用户机器再返回的完整过程，然后指向每个子系统的代码、包文档和 wire 协议。**加粗**术语的定义见 [glossary.zh.md](glossary.zh.md)。

## 组件

circus 有三个程序和一个 Web UI：

- **控制面**（`circus server`，Go，`internal/controlplane`）是唯一的服务器。它把所有持久状态保存在 SQLite 中，提供 Web UI 及其 API，接受 daemon 和 worker 的链路，在它们之间路由工具调用，并把会话调度到 worker 上。
- **设备 daemon**（`circus daemon`，Go，`internal/daemon`）运行在用户的机器上。它执行**设备调用**（Bash、Read、Write、Edit、后台任务、目录列举），准备项目工作区，搬运附件文件，并保存 Ledger 和记忆快照。它还负责启动和管理交互式终端。它不保存任何对话状态。
- **worker**（TypeScript，`worker/`）运行每个会话的 agent：Claude Code 通过 Claude Agent SDK，Codex 通过 app-server。它从控制面租用会话并发布视图事件。Claude Code 为每个持有的会话运行一个 CLI，并镜像其 transcript。Codex 会话按 worker 和提供方共享一个 app-server，把 rollout 存储在提供方的本地状态目录中，并镜像到会话 transcript 的 `codex-rollout` 下。
- **Web UI**（React，`web/`）是用户工作的地方：项目、会话、设备和 worker、模型提供方、Library、Ledger 和项目记忆。它只与控制面通信。

一台**机器**通过 `circus join` 按角色注册一次：作为**设备**（daemon 角色）、作为 **worker**，或两者兼有。每个角色都是一个独立身份，拥有自己的凭据。

```mermaid
flowchart LR
  subgraph Browser
    W[Web UI]
  end
  subgraph Server["Control plane host"]
    CP["control plane<br/>circus server"]
    DB[(SQLite)]
    OBJ[(Library objects<br/>local dir or S3)]
    GIT[(Ledger and memory<br/>Git repositories)]
    CP --- DB
    CP --- OBJ
    CP --- GIT
  end
  subgraph Machine["User's machine"]
    D["device daemon<br/>circus daemon"]
    WK["worker<br/>Node.js"]
    CC["Claude Code CLI"]
    FS[(project files)]
    WK --> CC
    CC --> FS
    D --> FS
  end
  MP[(Model provider API)]
  W -- "Connect RPC, WatchSession<br/>cookie session" --> CP
  D -- "/v1/link/daemon<br/>WebSocket, bearer token" --> CP
  WK -- "/v1/link/worker<br/>WebSocket, bearer token" --> CP
  CC -- "provider credential<br/>from GetLaunchEnv" --> MP
```

机器通常会主动连接控制面。在监听模式下，控制面反过来连接机器（`internal/controlplane/machinedial`、`internal/machinelistener`）；链路一旦建立，二者就是相同的（[getting-started.zh.md](getting-started.zh.md#监听模式)）。

### 各组件的运行位置

| 运行于 | 程序 | 持有 |
| --- | --- | --- |
| 服务器 | `circus server` | 用户、浏览器会话、机器身份和凭据哈希、项目、会话（租约、输入、transcript、视图事件、审批、授权）、调用元数据、提供方密钥（加密）、Library 对象、Ledger 和项目记忆仓库 |
| 用户的机器 | `circus daemon` | 其凭据；内存中正在运行的调用和最近结果；后台任务；`~/circus/projects/` 下的工作区；`<cwd>/.circus/attachments/` 下的附件副本；`<work_root>/.circus/<session_name>/` 下的 Ledger 和记忆快照 |
| 用户的机器 | worker 及其 agent | 其凭据；安装在 `<data>/agents/` 下的 agent；Claude Code CLI 和 Codex app-server，Codex rollout 和 ChatGPT 凭据存储在本地 |
| 浏览器 | Web UI | 除 `localStorage` 中的少量界面偏好（例如侧栏宽度），以及供首屏使用的上次登录用户外观副本外，没有持久数据；用户的设置（包括外观）都在服务器上 |

### 本机模式

Claude Code 和 Codex 在与会话设备同机的 worker 上运行本机会话，其原生工具直接运行。每个操作系统用户、容器和 `CIRCUS_INSTANCE` 都是一台独立的机器，因此一个设备至多有一个本机 worker；本机会话会等待它，而不是迁移到另一个 worker。远程 Claude Code 通过 daemon 链路运行文件和 shell 工具。远程 Codex 通过跨越两条链路的隧道访问设备的原生执行服务器。daemon 准备工作区、搬运附件文件、保存会话快照并提供路径选择器。参见 [wire/sessions.zh.md, "本机模式"](wire/sessions.zh.md#本机模式)。

## 信任边界

- **控制面**被其他所有组件信任。它认证每个浏览器请求（cookie 会话）和每条机器链路（bearer token），并检查请求中提到的每个对象都属于调用者的 Web 用户。
- **设备 daemon** 以该用户的本地权限执行控制面为其用户发送的任何设备调用。它自身不做授权。模型上传附件时，daemon 要求解析后的路径位于会话起始目录内，拒绝末段为符号链接的路径，并检查内容是否仍与扫描结果一致。浏览器下载和保存沿用预览规则，可以使用规范的绝对路径或相对于工作目录的路径，跟随符号链接访问设备上任何可读的普通文件。
- **worker** 凭据可以驱动控制面提供给它的、其用户的会话，并向同一用户的任何设备提交设备调用（`circus call` 用它做的就是这件事）。它无法访问另一个用户的设备或会话。
- **模型提供方**接收对话内容。控制面加密 API 密钥和 Claude OAuth token，并通过 worker 链路把它们发送给符合条件的 worker。Codex 在绑定的 worker 上管理 ChatGPT 凭据。
- 机器上报的身份字段（机器 id、主机名、操作系统）绝不用于授权。

[security.zh.md](security.zh.md) 有详细信息：凭据、吊销、审批与授权、传输以及静态存储的密钥。

## 一个会话的完整流程

**会话**是项目位置中的一次 agent 对话。它的**轮次**运行在持有该会话**租约**的 worker 上。模型目录决定每个新主会话或 agent 的类型。两种类型的主会话都可以创建两种类型的 agent。下面的序列展示的是 Claude Code。

```mermaid
sequenceDiagram
  autonumber
  participant B as Web UI
  participant CP as Control plane
  participant WK as Worker
  participant CLI as Claude Code CLI
  participant D as Device daemon
  B->>CP: SendMessage (records KIND_INPUT_ACCEPTED)
  B->>CP: WatchSession (durable events, then live ones)
  CP-->>WK: Offer (Attach stream)
  WK->>CP: AcquireLease
  CP-->>WK: Lease (epoch, config, state)
  WK->>CP: GetLaunchEnv
  CP-->>WK: provider environment
  WK->>CLI: start or resume the CLI
  WK->>CP: TakeInputs
  WK->>CP: ReportTurn STARTED
  CLI->>CLI: model request to the provider
  alt local session (the worker today)
    CLI->>CLI: run the tool on this machine
  else remote session
    WK->>CP: SubmitCall (session, epoch, tool_use_id)
    CP->>D: DispatchCall on the daemon link
    D-->>CP: DeviceResult
    CP-->>WK: CallUpdate result
  end
  WK->>CP: AppendTranscript, PublishEvents
  CP-->>B: view events
  WK->>CP: ReportTurn ENDED
  CP-->>B: turn ended
```

1. **输入。** `SessionService.SendMessage` 把消息记录为持久输入并唤醒调度器。浏览器用 `WatchSession` 跟踪会话，它在某个序号之后重放持久事件，然后流式发送实时事件。
2. **调度。** 一个有待处理工作且没有活动租约的会话，会被**提供**（**Offer**）给一个已连接、有余量且符合条件的 worker。本机会话只会被提供给它设备本地的 worker。显式 pin 会把 Claude Code 主会话限制在一个 worker 上。worker 获取**租约**，租约携带一个新的 **epoch**。之后每一次会话操作都指名该 epoch，并通过**栅栏**检查。
3. **启动。** 每次启动 CLI 之前，worker 会请求启动环境（`GetLaunchEnv`）：租约提供方的凭据和变量，它们会替换机器自身的任何凭据和变量。CLI 启动，或者从控制面持有的 transcript 恢复。
4. **轮次。** worker 取走输入（`TakeInputs`），把它们推送给 CLI，并报告轮次。工具调用在本地运行（本机模式），或作为设备调用在 daemon 链路上运行。当 Claude Code 通过 `canUseTool` 询问 worker 是否允许调用工具时，worker 可以在 Web UI 中发起**审批**。回调前被拦下的调用不会触发审批。批准后会创建一个**授权**（grant）和一条重试输入。
5. **结果。** worker 镜像每一条 transcript 条目（`AppendTranscript`）并发布视图事件（`PublishEvents`），控制面存储这些事件并分发给观察者。`ReportTurn ENDED` 结束轮次。
6. **空闲。** 空闲会话默认将其租约（及其 CLI）保持最多一小时，然后 worker 释放它；下一个输入会启动一个新租约，从存储的 transcript 恢复 CLI。提示（**Nudge**、`ReleaseIdle`、`LeaseRevoked`）告诉持有者某些东西发生了变化；它们永远不会取代栅栏。

## 子系统

每个子系统列出其代码、包文档及其在 wire 协议中的部分。

### 链路与 wire 协议

daemon 和 worker 各自与控制面保持一条已认证的二进制 WebSocket，承载有界的 Protobuf envelope：原始 Hello/Welcome 握手、分帧与分片、排序键、心跳和解码上限。代码：`internal/wire`（[doc.go](../internal/wire/doc.go)）、`internal/controlplane/gateway`（daemon 链路）、`internal/controlplane/workerlink`（worker 链路）、`internal/daemon/link`、`worker/src/wire` 和 `worker/src/link`。协议：[wire/transport.zh.md](wire/transport.zh.md)。

### 调用与至多一次派发

**调用**是一次设备调用，由提交者选择的**调用 id** 命名。路由器只保存元数据（存储中不保存请求内容或输出），并且每个调用至多派发一次：设备回复由 daemon 的派发 **boot** 做栅栏校验，使用相同 id 的重新提交会附加到已有调用上，结果无法确定的调用会被报告为 `unknown` 或 `lost`，绝不会运行两次。代码：`internal/controlplane/calls`（[DESIGN.md](../internal/controlplane/calls/DESIGN.md)）、`internal/daemon`（[doc.go](../internal/daemon/doc.go)）、`internal/daemon/bashtool`、`internal/daemon/fstools`、`internal/daemon/jobs`。协议：[wire/transport.zh.md, "对端观察到的排序"](wire/transport.zh.md#对端观察到的排序) 以及 [wire/worker-link.zh.md](wire/worker-link.zh.md#worker-链路操作) 中的调用操作。

### 交互式终端

daemon 为每个[终端](features/terminal.zh.md)创建一个伪终端并启动登录 shell。控制面通过 daemon 链路转发各页面的订阅。daemon 在内存中保留最近的输出，在链路恢复时报告存活的 shell。worker 不参与这个过程。

### 会话文件

[文件](features/files.zh.md)功能由 Web API 按新开终端的规则确定设备和目录，通过[设备查询](wire/daemon-link.zh.md#会话文件)列出一层目录或预览一个普通文件。daemon 在 `internal/daemon/fstools` 中限制根目录范围。两端都用 `internal/preview` 识别内容。控制面在返回响应后不保留副本。

### 会话与租约

草稿是发送第一条消息前承载标签页的主会话。存储层用 `sessions.draft` 标记这条记录，保证每名用户在每个项目里最多有一个有效草稿。常规查询会排除草稿。草稿可以准备默认工作区，使用终端、会话文件和附件。它没有 worker 租约和快照。工作区事件沿用 `WatchSession` 事件流。通知携带草稿标记，控制面据此跳过对 worker 和快照管理器的通知。

移动草稿时，控制面暂停接受新终端和终端重连，直到位置变更提交或回滚。它先移除已登记的终端，并通知 daemon 停止它们，随后更新位置，无需等待进程退出。

`CreateSession` 可以把草稿原地转为普通会话。在同一事务里，服务器应用请求的设置，并记录需要准备的快照。设备、本机模式、agent 种类和编排者标记从此固定。终端和附件沿用原会话 ID。客户端随后单独请求发送第一条消息。

worker 链路上的会话服务在单个存储事务中服务每一次会话操作，在每次写入时原子地检查栅栏（session、epoch、worker、boot、connection），把每个租约绑定到获取它或最后恢复它的连接，延长活动租约并使被放弃的租约过期（租约存活 60 秒，在其连接存活期间每 20 秒延长一次）。新的 worker 进程有新的 boot；它的第一个连接会释放该 worker 所有更早 boot 的租约。代码：`internal/controlplane/sessions`（[doc.go](../internal/controlplane/sessions/doc.go)），面向用户的那一半在 `internal/controlplane/webapi`（[doc.go](../internal/controlplane/webapi/doc.go)）、`internal/store`（[doc.go](../internal/store/doc.go)）和 `worker/src/runner`。协议：[wire/sessions.zh.md, "会话处理契约"](wire/sessions.zh.md#会话处理约定) 和 [wire/leases.zh.md, "栅栏与租约"](wire/leases.zh.md#围栏与租约)。

主会话可以通过 worker 链路创建具名 agent 会话。每个 agent 有自己的视图、transcript 和租约。项目在删除和关闭期间保留会话名。agent 不进入主会话列表，从它们的主会话获取消息，并在轮次结束时向主会话发送一条说明。调度器为每个租约选择提供方。

### 调度

控制面在创建普通主会话或 agent 时确定本机或远程模式。草稿暂用的模式可以在移动或转为普通会话时改变。它会考虑已连接、其已安装 agent 和当前提供方支持该模型和 effort、凭据可读、且其绑定的 worker 上具有所需 ChatGPT 登录的 worker。worker 和提供方的容量不影响选择。一个候选是健康的，条件是它的提供方有配额，且最高适用利用率至多 80%，忽略在 30 分钟内重置的窗口。已过去的重置按零计算。如果设备本地的 worker 是健康候选，会话就是本机的。否则，它把所有有配额的候选一起按常规的配额和负载顺序排序，并使用所选 worker 的位置。远程候选要求设备在线。当所有候选都因配额被排除时，如果本机 worker 是候选，新会话以本机模式等待；否则以远程模式等待。显式 Claude Code pin 使会话为本机，当且仅当被 pin 的 worker 对设备而言是本地的。

一个 worker 对某个设备是本机的，条件是：worker 已连接；两者共享机器 id（设备在线时用其活动链路的机器 id，否则用它身份中存储的机器 id；本机会话不需要 daemon）；机器没有被复制；并且，在设备在线时，它们的主机 boot id 相同或其中之一未知。worker 离线或不是本机的本机会话会以 `worker_offline` 排队。

会话会被提供给符合条件的 worker，该 worker 有一个提供其模型且有余量的提供方。应用配额窗口可以把某个提供方排除，直到重置，或影响它在符合条件的提供方中的排名。无法被提供的会话会记录一个队列原因，Web UI 会显示它，例如配额耗尽、提供方已满或 worker 已满。容量不足时，控制面会请求归还空闲租约（`ReleaseIdle`）。代码：`internal/controlplane/sessions`（[doc.go](../internal/controlplane/sessions/doc.go) 中的 "Scheduling" 和 "Providers and queue reasons"）、`internal/controlplane/providers`。协议：[wire/leases.zh.md, "提示"](wire/leases.zh.md#提示) 和 [wire/sessions.zh.md, "提供方与启动环境"](wire/sessions.zh.md#提供方与启动环境)。

未 pin 的 Claude Code 会话可以利用其先前提供方的提示缓存亲和性。Codex 会话优先选择其上一个租约的 worker 和提供方，然后选择任意 worker 上的同一提供方，最后才使用常规排序。偏好只在有余量接收该会话的 worker 之间适用，并且在提供方因配额被排除或其适用窗口高于 90% 时不适用。已满的上一个 worker 会立即让位。新的持有者可以从会话 transcript 恢复 rollout。ChatGPT 提供方保留其 worker 绑定。

### Codex 设置与审批

Codex 以不受限制的文件系统和网络访问运行。它的主会话默认提供完全访问，对选定操作请求审批，或使用 Guardian 自动审查。在 ask 模式下，worker 会立即拒绝被门控的操作，然后记录一个待处理审批。批准它会排队一次带一次性授权的重试。Codex 的问题也会结束当前轮次并等待排队的回答。Codex agent 使用完全访问。主会话可以为下一轮更改其权限模式、模型、effort 和 fast 设置。参见 [wire/sessions.zh.md, "Codex 会话设置与审批"](wire/sessions.zh.md#codex-会话设置与审批)。

### 提示缓存保活

Claude Code worker 在每次请求后报告主线程的提示缓存（年龄、TTL 层级、上下文大小、前缀稳定性）。开启会话的开关后，控制面会在缓存过期前不久安排一次刷新，适用于空闲会话和等待审批或回答的会话，时间限制取决于层级（数值见 [operations.zh.md](operations.zh.md#提示缓存保活)）。一次尝试是一个一次性 fork 的 CLI，它发送一个请求，一旦看到缓存读取就被杀掉；保活不算活动。代码：`internal/store/keepalive.go`、`internal/controlplane/sessions`、`worker/src/runner/keepalive.ts` 和 `cache.ts`。协议：[wire/leases.zh.md, "提示缓存保活"](wire/leases.zh.md#提示缓存保活)。面向用户的行为：[operations.zh.md](operations.zh.md#提示缓存保活)。

### 资料空间与附件

每个用户的资料空间（Library）条目和每个主会话的附件，作为引用计数对象存储（本地目录或 S3），元数据在 SQLite 中。浏览器通过 HTTP 上传和下载。在消息里选用资料空间条目会把它复制进会话，把附件的某个版本存进资料空间则复制到资料空间。在对话中，附件以 `circus://attachment/<id>` 链接出现；主会话的模型从 worker 中的进程内 MCP 服务器获得附件的 list、read 和 upload 工具，没有资料空间工具。文件内容在控制面和会话设备之间通过 daemon 链路传输。代码：`internal/controlplane/webapi`（`attachments.go`、`library*.go`）、`internal/store/sqlite`（`attachments.go`、`library*.go`）、`internal/objstore`、`internal/daemon/workspace/library`、`worker/src/library`。功能：[features/library-attachment.zh.md](features/library-attachment.zh.md)。协议：[wire/sessions.zh.md，"消息附件"](wire/sessions.zh.md#消息附件)、[wire/daemon-link.zh.md，"daemon 链路上的附件传输"](wire/daemon-link.zh.md#daemon-链路上的附件传输)、[wire/worker-link.zh.md，"worker 链路上的附件"](wire/worker-link.zh.md#worker-链路上的附件)和 [web-api.zh.md，"会话附件"](web-api.zh.md#会话附件)。运维：[operations.zh.md](operations.zh.md#library-存储)。

### 工作区

没有路径的项目位置使用项目的**工作区**，即 wire 协议定义在设备上的默认目录。控制面在会话第一个轮次之前用一次设备调用准备它，并在项目删除时移除它。代码：`internal/controlplane/workspaces`、`internal/daemon/workspace`（[doc.go](../internal/daemon/workspace/doc.go)）。协议：[wire/daemon-link.zh.md, "工作区准备"](wire/daemon-link.zh.md#工作区准备)。

agent 没有自己的工作区。主会话创建 agent 时，控制面先让主会话的设备检查指定的目录（`DeviceCall.check_directory`），再在同一个事务里创建 agent 会话和它的第一条输入。多个 agent 可以共用一个目录，关闭或删除 agent 都不会动它的目录。worktree 由主会话自己创建和删除，daemon 只负责为它们安装项目的初始化脚本（见[设备](devices.zh.md#设备-daemon-服务)）。

### Ledger 与项目记忆

每个项目为其决策 Ledger 和 Markdown 记忆各自拥有独立的 Git 仓库。主会话在创建时获得已启用种类的快照。agent 会收到其主会话的就绪快照路径，并以只读方式访问文件工具。控制面在每次主会话轮次后收集变更。owner 或 integrator 合并 Ledger changeset。无问题的记忆 changeset 若能快进，会以会话的名义自动发布，有分歧的 changeset 则等待 integrator。参见 [ledger.zh.md](features/ledger.zh.md) 和 [memory.zh.md](features/memory.zh.md)。代码：`internal/ledger`、`internal/ledger/snapshot`、`internal/controlplane/ledgersnaps`、`internal/controlplane/ledgerslots`、`internal/daemon/ledgersnap`。协议：[wire/ledger-snapshots.zh.md, "会话 Ledger 快照"](wire/ledger-snapshots.zh.md#会话-ledger-快照)。

### 存储与冷存储

设备调用记录保存元数据。会话 transcript 和持久视图事件可以包含工具输出。SQLite 以 `synchronous=FULL` 的 WAL 模式运行；持久计时器位于同一数据库并在租约下运行。创建或移动草稿、打开终端和添加附件都会更新草稿的最后活动时间。每日任务在设备在线且已上报终端时，才会删除最后活动时间距今超过七天且没有存活终端的草稿。草稿不参与自动归档和冷存储。任务随后自动归档符合条件的空闲会话，把旧 transcript 打包进压缩的 Library 对象，随后从 Claude Code transcript、Codex rollout 和存储的对话视图中清除其工具输出。代码：`internal/store`（[doc.go](../internal/store/doc.go)）、`internal/store/sqlite`、`internal/controlplane/timers`、`internal/controlplane/coldstorage`、`internal/objstore`。运维：[operations.zh.md](operations.zh.md#会话冷存储)。

### 更新

`circus update` 在验证 SHA-256 后安装最新的 CLI 发布包，把已安装的 worker 服务移动到匹配的 worker 包，并重启服务。控制面可以通过向机器在线、已安装的角色发送 `UpdateMachine`，从 Web UI 启动相同的更新。代码：`internal/selfupdate`、`internal/workerservice`、`internal/userservice`、`internal/controlplane/updates`。协议：[wire/daemon-link.zh.md, "机器更新"](wire/daemon-link.zh.md#机器更新)。运维：[devices.zh.md](devices.zh.md#更新)。

## 仓库布局

| 路径 | 用途 |
| --- | --- |
| `proto/circus/v1/` | Protobuf 消息和服务：设备调用、链路、注册、daemon 和 worker 链路、会话、项目、机器、Library、Ledger |
| `buf.yaml`、`buf.gen.yaml` | 协议检查和本地代码生成 |
| `gen/go/circus/v1/` | 生成的 Go 消息和 Connect 服务 |
| `gen/ts/` | 生成的 TypeScript workspace 包 `@circus/proto` |
| `docs/` | 本文档以及 wire 协议（[wire/](wire/README.zh.md)）和 Web API（[web-api.zh.md](web-api.zh.md)） |
| `cmd/circus/` | circus CLI：`server`、`join`、`daemon`、`worker`、`doctor`、`call`、`ledger`、`update`、`version`，以及 `internal` 辅助命令（`exec-guard`、`worker-rejected`） |
| `cmd/circus-fakeworker/` | 开发命令（构建标签 `dev`），为 Web UI 运行脚本化 worker |
| `internal/controlplane/` | circus server：注册、认证、HTTP、TLS、健康检查、计时器、调用路径组合 |
| `internal/controlplane/calls/` | 仅元数据的路由，带 boot 栅栏的至多一次派发 |
| `internal/controlplane/terminal/` | 终端注册表、Web API 和按页面转发的数据流 |
| `internal/controlplane/coldstorage/` | 草稿清理、自动归档、transcript 打包和清除 |
| `internal/controlplane/gateway/` | 已认证的 daemon 链路、其共享 wire 预算和注册表 |
| `internal/controlplane/ledgerslots/` | 限制 ledger 的内存密集操作，按总量和按用户 |
| `internal/controlplane/ledgersnaps/` | 会话 Ledger 和记忆快照的准备、收集与 rebase |
| `internal/controlplane/machinedial/` | 控制面到监听模式机器的出站链路 |
| `internal/controlplane/providers/` | 封存模型提供方密钥并构建 CLI 的启动环境 |
| `internal/controlplane/questions/` | 校验 Claude Code 和 Codex 的问题以及用户的回答 |
| `internal/controlplane/sessions/` | worker 链路上的会话服务：操作、租约、调度、事件总线 |
| `internal/controlplane/timers/` | 基于租约的持久控制面计时器运行器 |
| `internal/controlplane/updates/` | 从 Web UI 启动的机器更新 |
| `internal/controlplane/webapi/` | Web UI 的 Connect 服务（项目、机器、会话、Library、Ledger、记忆）以及 Library HTTP 传输 |
| `internal/controlplane/workerlink/` | `/v1/link/worker` 上调用路径的 worker/CLI 一侧 |
| `internal/controlplane/workspaces/` | 通过设备调用准备项目默认目录 |
| `internal/daemon/` | 设备 daemon：工具注册表、调用派发器、后台任务接线 |
| `internal/daemon/bashtool/` | Bash 和 TaskStop 工具：快照、输出上限、进程组 |
| `internal/daemon/dirlist/` | 为 Web UI 的路径选择器浏览目录 |
| `internal/daemon/fstools/` | 与原生兼容的 Read、Write 和 Edit 工具 |
| `internal/daemon/jobs/` | 后台任务生命周期、所有权、事件和保留 |
| `internal/daemon/ledgersnap/` | 会话 ledger 快照的设备调用 |
| `internal/daemon/link/` | daemon 唯一的出站控制面连接 |
| `internal/daemon/terminal/` | shell 管理、伪终端读写和输出回放 |
| `internal/daemon/toolcontext/` | 派发器和工具共享的执行计时器信号 |
| `internal/daemon/workspace/` | 设备上的工作区准备和移除 |
| `internal/daemon/workspace/library/` | 会话设备上的附件传输 |
| `internal/ledger/` | Ledger 和记忆 Git 仓库以及 Ledger SQLite 索引 |
| `internal/ledger/snapshot/` | ledger 的纯目录副本和变更检测 |
| `internal/auth/` | 机器凭据、密码和 OIDC 人类登录、设置 token 和浏览器会话 |
| `internal/config/` | 严格服务器 YAML 配置和 OIDC 密钥覆盖 |
| `internal/circushome/` | CLI 本地目录的 `CIRCUS_HOME` 解析 |
| `internal/credfile/` | `circus join` 写入的本地凭据文件 |
| `internal/machineid/` | 注册时和 Hello 中上报的机器事实：机器 id、主机 boot id、操作系统用户、`CIRCUS_INSTANCE` |
| `internal/daemonlock/` | daemon 的单实例锁（worker 的是：`worker/src/instance-lock.ts`） |
| `internal/machinelistener/` | 监听模式链路的机器一侧 |
| `internal/identifier/` | 调用、会话和 agent ID 的 wire 语法 |
| `internal/loopback/` | 共享的仅回环明文规则和 HTTP 客户端 |
| `internal/execguard/` | `circus internal exec-guard`，每个 Claude Code CLI 的监督者 |
| `internal/gitenv/` | 将 Git 命令与调用者的仓库上下文隔离 |
| `internal/objstore/` | 本地磁盘或 S3 上的 Library 对象存储 |
| `internal/selfupdate/` | 经过验证的 CLI 自更新和 worker 包下载 |
| `internal/userservice/` | 设备 daemon 和 worker 的按用户 systemd 与 launchd 服务 |
| `internal/workerservice/` | worker 发布包（下载、验证、解包）以及基于它们的 worker 服务 |
| `internal/workerclient/` | `circus call` 使用的单个已认证 worker 连接 |
| `internal/wire/` | 已认证二进制 WebSocket 上的有界 protobuf 传输、其调度表和原始 Hello 握手 |
| `internal/wire/wiretest/` | 带方向性故障的有界内存双工 Conn |
| `internal/prompts/` | 控制面写给模型的文本：提醒、通知和回答，附 golden 文件 |
| `internal/store/` | 控制面领域类型和 Store 接口 |
| `internal/store/sqlite/` | SQLite 存储后端（WAL、synchronous=FULL、内嵌迁移） |
| `internal/store/sqlite/sqlitetest/` | 用于测试的全新已迁移 SQLite 数据库 |
| `internal/store/storetest/` | Store 契约测试套件、故障注入和崩溃重启测试装置 |
| `internal/clock/` | 共享时钟和手动推进的假时钟 |
| `internal/textutil/` | UTF-8 解码和 UTF-16LE 转换辅助函数 |
| `internal/testutil/` | 测试辅助：`fakeworker`（脚本化 worker）、`fakemodel`（假 Messages API）、`workerclient`、`leakcheck`、`fakerelease`、`npmstub`、`providertest`、`dbtemplate`、`diskimage`、`paritypath`、`wait` |
| `web/` | Web UI（React、Vite）；见 [web/README.md](../web/README.md) |
| `worker/` | TypeScript worker；见 [worker/README.md](../worker/README.md) |
| `scripts/` | 发布清单和 e2e 竞态分组脚本 |
| `tests/e2e/` | 进程端到端测试：真实 server、daemon、worker 和 CLI 二进制 |
| `tests/parity/` | 捕获的原生工具行为夹具、捕获装置和行为说明 |
| `tools/mutate/` | 变异测试驱动 |
| `tools/proxycases/` | 生成 worker 测试用于比较的代理选择用例 |
| `go.mod`、`go.sum` | Go 模块和固定版本的生成器工具 |
| `package.json`、`package-lock.json` | npm workspace 和固定版本的 Node 依赖 |
| `Taskfile.yml` | 生成、lint、测试、竞态、e2e、模糊测试、种子、构建和漂移检查（[Task](https://taskfile.dev)） |
| `.github/workflows/` | `ci.yml`（每次推送和拉取请求时的检查）、`nightly.yml`（路由种子扫描和 e2e 竞态分组）和 `release.yml`（`v*` 标签上的发布构建）；见 [development.zh.md](development.zh.md#测试层级) |
