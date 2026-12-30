# 运行服务器

[English](operations.md) | 中文

本页面向运行控制面（`circus server`）的人：它的配置、登录、Web API 的限制、存储、备份和部署。Ledger 有自己的页面，[ledger.zh.md](features/ledger.zh.md)。这些设置背后的安全模型在 [security.zh.md](security.zh.md)。

## 配置

`circus server --config config.yaml` 读取一个必需的 YAML 文件（默认：工作目录中的 `config.yaml`）。未知键是错误。复制 [config.example.yaml](../config.example.yaml) 并恰好选择一种传输模式：`tls_cert` 加 `tls_key`、用于 TLS 反向代理的 `behind_proxy`，或仅用于回环明文的 `dev_insecure`。唯一的其他服务器标志是 `--debug`；提供它会覆盖 `debug` 键，包括 `--debug=false`。`listen` 默认为 `:8443`。`public_url` 是浏览器来源以及交给加入机器的基 URL；没有它时，注册使用请求 URL。`public_url` 必须是一个来源：带有路径（`/` 除外）、查询或片段的 URL 会被拒绝。在没有 `public_url` 的代理后面，设置横幅会打印一个相对路径和一条配置浏览器来源的提示。

`release_check`（默认开启）使服务器在启动时及每六小时从 GitHub 读取最新的 circus 发布版本，通过 `HTTPS_PROXY`（若已设置），以便在 Web UI 中提供机器更新（[devices.zh.md](devices.zh.md#从-web-更新)）；`false` 则不提供任何更新且不发出请求。`config.example.yaml` 列出了其余键（超时、心跳、消息和池大小）及其默认值。

管理子命令（`enroll-token`、`device`、`worker`）也接受 `--config` 并读取其 `db` 键；它们只打开已存在的数据库：

```sh
circus server enroll-token create --user <email> --role daemon|worker|both [--replace <name>] [--ttl 1h] [--url https://host:port] [--config config.yaml]
circus server device|worker list [--config config.yaml]
circus server device|worker revoke --user <email> <name> [--config config.yaml]
```

## 首次启动与超级用户

每次在没有超级用户的情况下启动时，JSON 日志会打印一个设置横幅，其中带有 `/setup?token=...` 链接。这是唯一被记录的密钥：在设置完成前，请把日志视为敏感信息。该 token 仅以哈希形式存在于内存中，重启时会改变，并在设置完成后失效。`AuthService.Setup` 使用电子邮件和 8–72 字节的密码创建超级用户；`Login`、`Logout` 和 `WhoAmI` 提供浏览器会话。设置页面是 Web UI 的一部分，因此服务器必须内嵌它（`task build:webui` 或发布镜像）。

## 登录与浏览器会话

已登录用户可调用 `UpdateSettings` 更改开发者模式、自动归档天数、名字和外观设置（主题、语言、代码字体和字号、界面字号和内容字号），这些设置在每个浏览器里都一样。开发者模式默认为关闭。自动归档默认为 14 天，接受 0（关闭）、7、14、30 或 90 天。密码哈希使用 bcrypt cost 12。会话 cookie 是 HttpOnly、SameSite=Lax 和 Secure，除非启用了 `dev_insecure`。空闲会话在 7 天后过期；所有会话在 30 天后过期。过期会话由定期清理删除。只存储会话 token 的 SHA-256。

失败的密码尝试在 bcrypt 之前同时预留一个 email/IP 桶和一个独立的 IP 桶。email/IP 桶在 10 分钟内失败 5 次后封锁 3 分钟。IP 桶允许 50 次失败（即使电子邮件改变），然后封锁 10 分钟。设置尝试按 IP 限制，规则与 email/IP 桶相同（5 次失败，然后 3 分钟）。四个密码比较并发运行；请求最多排队 3 秒或直到其上下文结束。队列超时返回 `RESOURCE_EXHAUSTED`。使用 `behind_proxy` 时，若 `X-Forwarded-For` 最右侧条目是有效 IP，限制器就使用它，否则回退到对端地址。代理必须追加或替换该头部。没有此头部的第一个请求会在每次服务器运行中记录一条警告。

当设置了 `public_url` 时，Origin 不是 `public_url` 的 Connect 请求会被拒绝；没有 Origin 的请求（非浏览器客户端）会被接受。没有 `public_url` 时 Connect API 不检查 Origin，只有 SameSite=Lax cookie 抵御跨站请求。对于任何超出回环的部署，请设置 `public_url`。

### OIDC

OIDC 是可选的。配置 `oidc.issuer`、`oidc.client_id`，以及可选的 `oidc.client_secret`（优先使用 `CIRCUS_OIDC_CLIENT_SECRET`，它仅在非空时覆盖文件中的值），还有 `oidc.display_name`。OIDC 需要 `public_url`；向提供方注册 `<public_url>/auth/oidc/callback`。登录从 `/auth/oidc/login?next=/` 开始；通过 OIDC 进行设置还需提供 `setup_token`。发现是惰性的，因此提供方离线时服务器也能启动。PKCE、state 和 nonce 保护该流程。在超级用户创建之前，普通 OIDC 登录是禁用的。经过验证的 UserInfo 电子邮件只有在现有账户在该签发方尚无身份时才能绑定该账户；同一签发方下的不同 subject 会被拒绝为 `account_conflict`。因此，通过密码创建的超级用户可以绑定其第一个 OIDC 身份。这信任所配置的 IdP 只在该账户拥有该地址时才将电子邮件标记为已验证。现有的 issuer/subject 身份继续标识其原用户。经过验证但不匹配任何用户的电子邮件会创建一个新的普通用户，因此 IdP 允许登录配置客户端的每个人都会获得一个账户。

## 机器与注册

`ProjectService` 和 `MachineService`（`proto/circus/v1/project.proto`、`machine.proto`）使用相同的 cookie 和 Origin 规则。任何已登录用户都可以调用 `MachineService.CreateEnrollLink` 为其账户注册设备、worker 或两者。该链接使用 `public_url`，一小时后过期，并为每个角色携带一个 token。Web 签发允许每个用户最多 16 个未使用、未过期的 token。CLI 签发的 token 计入此额度，而 CLI 可以不受该数量限制地签发 token。一个用户最多可注册 32 个活动设备和 4 个活动 worker。`ListDevices` 只列出调用者的设备，包括调用者是超级用户时。`SetWorkerGrant` 打开或关闭调用者某个 worker 的 integrator 授权（见 [ledger.zh.md](features/ledger.zh.md#changeset)）；`ListWorkers` 显示它。该授权在 worker 被吊销时结束。

Web UI 的**添加设备**对话框接受一个可选名称，输入时按服务器规则检查；它打印的命令随后使用 `--name <name>` 加入，没有名称时使用机器的主机名加入。带 `replace_id` 的 `CreateEnrollLink` 为调用者的某个设备（daemon 角色）或 worker（worker 角色）签发重新加入链接；`ListDevices` 报告每个设备的 id。

## 项目

一个项目属于一个 Web 用户，具有名称（去除首尾空白，1–64 个字符，按用户忽略大小写唯一）、可选的 git 仓库 URL 和 0–16 个位置。位置是一个设备，以及可选的一个按该设备操作系统规范化的绝对路径；没有路径时它代表设备的默认目录 `~/circus/projects/<project_id>`（每个设备至多一个），报告为 `effective_path`。一个用户的项目最多包含 1000 个条目，名称、仓库 URL 和路径合计 4 MiB。带 `expected_updated_at_unix_ms` 的 `UpdateProject` 只应用于调用者读取的版本，否则返回 `ABORTED`。项目绑定其 Web 用户拥有的设备。设备的 `online` 来自本进程的活动 daemon 链路。

## 会话

`SessionService`（`proto/circus/v1/session.proto`）以相同的 cookie 和 Origin 规则向 Web UI 提供会话。会话属于拥有其项目的 Web 用户。只有该用户的 worker 服务其会话，且会话配额按用户适用。每次调用都通过调用者的一个项目解析会话，其他情况返回 `NOT_FOUND`；不带项目的 `ListSessions` 跨越调用者的项目。它默认列出未归档会话，使用 `archived=true` 时列出已归档会话。`SetSessionsArchived` 一次归档或取消归档最多 1,000 个会话。已归档会话仍可运行、打开、重命名和删除。`SetSessionsRead` 在一个请求中把最多 1,000 个会话标记为已读或未读。`sessions` 表存储未读标志以及用于查找第一条未读消息的持久事件位置。结束一个轮次、创建审批或问题，或进入 broken 状态会设置该标志。标记为已读会把位置推进到最新的持久事件。把已读会话标记为未读会把它移到最后一个轮次之前，如果没有轮次则移到零。

`CreateSession` 在调用者一个未吊销的设备上的项目位置（`location_index`，或项目最后使用的位置，然后会记录它）开始，否则返回 `FAILED_PRECONDITION`；服务器填充 `device` 和工作目录（该位置的路径，或其默认目录，尚未创建）。服务器还决定本机模式（`config.local`，客户端不得设置）。请求的 worker 在其对设备是本地时使会话为本机。没有请求的 worker 时，会话未被 pin，服务器按共享放置规则（[wire/sessions.zh.md, "本机模式"](wire/sessions.zh.md#本机模式)）决定模式：当设备本地的 worker 能以健康配额运行该模型时为本机，否则把所有候选一起排序。在本机模式下，Claude Code 直接在机器上运行其内置工具。`SendMessage` 把消息记录为持久的 `KIND_INPUT_ACCEPTED` 视图事件并返回其 seq。重复的 `client_msg_id` 返回相同的输入和 seq。新消息或生效的审批解析也会取消归档会话。`WatchSession` 在 `after_seq` 之后重放持久事件，然后跟随实时事件，包括短暂事件；空闲流每 25 秒收到一次保活（一种 `KIND_UNSPECIFIED` 类型的短暂事件）。流在约一小时后结束（±10 %），并在其浏览器会话被登出或过期后的 30 秒内结束。每个 Web 用户至多 32 条流，总计 256 条。

一个用户最多可以有 10,000 个会话，包括空闲和已归档会话。参见 [web-api.zh.md, "用户侧 API"](web-api.zh.md#用户侧-api)。

删除会话会立即隐藏它，即使在轮次期间也是如此。worker 中断该轮次并归还其租约。控制面请求在线设备停止后台任务，并在所有调用终止且其租约结束后移除会话。一个设备在重新连接时若仍带有已删除会话的运行中任务，会被请求停止它。删除项目会隐藏其所有会话，在移除工作区目录之前请求停止它们的任务，并按设备返回结果。项目名称在删除被接受后即可复用。会话 transcript 在条目或会话存储上限时变为只读。transcript 达到用户级上限的用户可以完成正在运行的轮次并排队更多输入。排队的轮次在删除释放足够的 transcript 存储后开始。删除带有 Ledger 变更的会话在 [ledger.zh.md](features/ledger.zh.md#删除会话与项目) 中描述。

### 提示缓存保活

输入框在 worker 报告过主线程的缓存过期时间时就会显示它。在某个会话的缓存详情中启用**保持缓存存活**。该开关初始关闭，归档会清除它。如果前缀不稳定或缓存已过期，保活会等待另一个轮次。具有稳定前缀的会话可以在空闲时或等待审批或回答时保持存活。

保活会在过期前用同一提供方下的一个简短的独立模型请求刷新缓存。五分钟层级在剩余两分钟时尝试，并在最后一个轮次结束或开关启用（以较晚者为准）后最多运行两小时。一小时层级在剩余十分钟时尝试，并以相同方式计算，最多运行二十小时。不匹配或错过的刷新会停止尝试，输入框会显示原因。新轮次或关闭再打开会重置时间限制。失败的尝试会退避（五分钟层级至少 10 秒，一小时层级 30 秒），每个缓存生命周期最多三次尝试。保活请求可能产生缓存读取 token 费用。它们会出现在开发者模式中，并且不改变对话历史、未读状态和会话活动。参见 [wire/leases.zh.md, "提示缓存保活"](wire/leases.zh.md#提示缓存保活)。

## 数据库

SQLite 数据库默认为 `$XDG_DATA_HOME/circus/circus.db`（`~/.local/share/circus/circus.db`）；`db` 键可移动它。它以 `synchronous=FULL` 的 WAL 模式运行（`internal/store/sqlite`）。

## 模型提供方密钥

模型提供方密钥（API 密钥、OAuth token 和自定义变量值）使用 AES-256-GCM 加密存储。密钥是数据库旁的 `provider.key`（`provider_key_file` 覆盖路径）：首次启动时以 0600 模式创建的 32 个随机字节。服务器拒绝其他大小的密钥文件，或组或其他用户可读的密钥文件。把它与数据库一起备份；如果它丢失或被替换，服务器仍会启动，但每个提供方都会报告其密钥不可读，其会话会等待用户重新输入密钥（或 token）和变量值。同一个密钥封存控制面在连接监听模式机器时出示的长期 token。

## Library 存储

Library（资料空间）保存每个用户上传的文件和文件夹快照。每个主会话另有自己的附件：用户在消息中添加的文件和模型发布的文件，带有编号的版本。在消息里选用 Library 条目会把它复制进会话，把附件的某个版本存进 Library 则会复制到 Library。存入的条目即使在来源会话删除后仍保留其 ID。删除会话会删除它的附件。参见 [features/library-attachment.zh.md](features/library-attachment.zh.md)。

新会话创建前在输入框中添加的文件是待绑定附件。它们立即计入配额，如果会话的第一条消息没有绑定它们，24 小时后过期。每名用户最多有 100 个待绑定附件，其中的文件夹条目合计最多 100000 条，空文件也计数。冷存储默认在 30 天后清除附件内容（见[会话冷存储](#会话冷存储)）。

`user_storage_quota_bytes` 设置默认为每个用户 20 GiB。配额合并逻辑会话 transcript 字节、Library 条目和每个附件版本（包括待绑定附件）的原始大小，以及未完成文件夹上传的预留。会话 Web 视图被排除。来自同一用户的相同字节共享一个存储对象，每个条目或版本仍按其完整大小计入用量。达到配额时，会话在开始另一轮之前排队。超过配额的上传会被拒绝。删除 Library 条目或会话、中止文件夹上传或使其过期，以及清除附件内容，都会触发对排队会话的另一次评估。

默认情况下，服务器把 Library 对象存储在 SQLite 数据库旁的 `library/` 中。设置 `storage.backend: local`，并可选地设置 `storage.local_dir` 以选择另一个目录。要使用兼容 S3 的存储，设置 `storage.backend: s3`，并把 `storage.s3.endpoint` 配置为 HTTP 或 HTTPS 来源，配置一个已存在的 `bucket`、可选的 `region` 和键 `prefix`，如果端点需要路径风格寻址，则设置 `path_style: true`。不可达的 bucket 不会阻止控制面运行。服务器会记录启动失败，Library 请求会返回不可用，直到 bucket 探测成功。把访问密钥放在一个单独的私有常规 JSON 文件中（模式 0600 或更严格），路径为 `storage.s3.credentials_file`，包含字符串字段 `access_key_id` 和 `secret_access_key`。为每个数据库使用专用目录或 S3 bucket 前缀。配置 S3 使未完成的分段上传过期，以便在服务器上传过程中停止时回收分片。启用 bucket 版本控制时，已删除的版本会保留，直到 bucket 使其过期。

## 会话冷存储

控制面每天在其本地时区（`TZ`，容器中默认 UTC）的 01:45 运行会话维护，如果错过了计划运行，则在启动时补跑一次。每次运行在检查冷存储之前自动归档会话。一个会话在其最后活动和最后一次取消归档都早于用户设置后，就有资格自动归档。已归档、正在删除、正在运行、排队中、未读、被观察，或等待审批或回答的会话被排除。自动归档影响列表可见性，并在下次列表刷新时生效。

```yaml
cold_storage:
  pack_after: 336h
  clear_after: 720h
```

两个时长都从最后活动算起。默认在 14 天后，控制面把 transcript（包括子 agent 记录）打包成与 Library 上传相同后端中的引用计数 zstd 对象。Web 视图保留在 SQLite 中，打包会保留 transcript 计费。默认在 30 天后，任务在打包的 transcript 和存储的视图中把工具输出和随用户消息内联发送的图片替换为 `[Tool result removed after 30 days]`，并重新计算用量。在此之前，这些图片计入 transcript 上限。Library 报告活动、已打包或已清除的阶段。

会话清理之后，同一每日任务还会清理该会话中最新版本早于 `clear_after` 的附件。每次运行都会重新检查已清理的会话，所以当时还太新的附件会在之后清理。清理会删除所有版本的内容，并在同一事务中释放其用量；名称以及各版本的大小和时间保留。大文件夹分批释放其中的文件，任务中断后从停下的地方继续。

向冷会话发送工作会将其排队等待恢复。控制面一次最多恢复四个会话，并重试临时存储故障。打开会话会直接读取其 Web 视图。如果包损坏，会话进入 broken 状态。接受历史缺口会以空 transcript 继续，删除会话会释放包以供回收。

## 上传与下载限制

上传要求 Content-Length，每个文件最多允许 2 GiB，每个用户四个并发请求，全服务器 32 个。每个待处理的文件夹上传在一小时不活动或创建后 24 小时后过期，以先到者为准。文件 PUT 在请求运行期间保持其预留活动，直到硬截止时间。开始或完成文件 PUT，或尝试提交活动上传，会续订其空闲截止时间。一个用户最多可持有四个待处理的文件夹上传。声明文件夹的 RPC 在解码前认证，每个用户允许一个 manifest，全服务器两个，并把每条消息限制为 62,081,658 字节和 10,000 个条目。其他 Library RPC 接受最多 4 KiB 的请求。

每个上传使用有界流式缓冲区，包括一个 32 KiB 输入缓冲区，以及需要时一个 256 KiB 窗口的 zstd 编码器。S3 一次缓冲一个 8 MiB 分片。服务器把存储形式写入一个临时文件。对于本地存储，它在对象根目录下暂存并通过重命名发布。对于 S3，它在数据库旁暂存。当所有 32 个槽位已满时，暂存数据可达约 64 GiB 加上压缩帧开销。准入会考虑在途暂存字节，并在暂存文件系统上保留至少 `storage.disk_reserve_bytes` 可用空间。零选择默认值 1 GiB。磁盘空间耗尽的上传返回 HTTP 507。等待垃圾回收的已发布对象会使用额外空间。

每个下载使用一个 32 KiB 复制缓冲区，以及至多一个 256 KiB 窗口的 zstd 解码器。它一次打开一个本地对象文件或 S3 响应。ZIP 下载还会为最多 10,000 个路径保留一个 manifest 和中央目录。单文件下载大致预算 4 MiB 活动工作内存，ZIP 为 24 MiB。每个用户八个并发下载、全服务器 64 个时，ZIP 工作集合计可达约 1.5 GiB。所有下载都是附件。

浏览器上传读取、浏览器下载写入和 S3 传输在 60 秒无进展后超时。S3 上传请求会以退避重试临时错误，失败的分段上传会被中止。清理计时器每分钟最多排空 45 秒的批次。无引用对象在其最后一个引用释放十分钟后可被回收，正在进行的下载会保持其对象被固定。

## 连接限制

`worker_connections`（默认 32，至少 1；零选择默认值）限制已认证的 worker 连接。每个 Web 用户最多可持有 16 条链路，每个凭据最多 4 条。`circus call` 链路计入这些上限。两个用户就可以填满默认的全局 worker 连接上限。随着用户数量增长，请增加 `worker_connections`。达到上限时返回 HTTP 503。每个连接可打开 64 个操作。daemon 连接限制固定为 100。

每个用户获得每个全局路由器预算的一半，用于订阅槽位、待处理调用数量和字节，以及缓冲的更新字节。这可以防止一个用户独自耗尽这些预算。两个用户一起仍可将其填满。

### 终端限制

每个主会话最多有 8 个[终端](features/terminal.zh.md)。除终端进程本身外，daemon 为每个终端预留 1 MiB 内存存放最近的输出。每个浏览器页面为终端打开一条 WebSocket。页面在这条连接上最多订阅 16 个终端，第 17 个订阅会关闭页面的 WebSocket。每个订阅在页面确认之前最多允许 256 KiB 在途输出。发往一个页面的其他消息最多排队 512 条、总计 1 MiB，超过时服务器同样关闭页面的 WebSocket。同一用户打开第 17 条 WebSocket 时会关闭最早的一条。每个终端在每一跳（服务器发往设备的队列，以及 daemon）最多排队 1 MiB 输入，放不下时只丢弃该终端的这次输入。

终端 WebSocket 始终要求 Origin。请将 `public_url` 设为浏览器访问的准确来源。未配置时，代理应转发原始 Host 头，包括端口。服务器将它与 Origin 中的主机名和端口比较，允许协议不同，方便代理终止 TLS。

## 内存

所有 daemon 链路共享一个 `wire.Budget`，其大小由 `send_pool_bytes` 和 `receive_pool_bytes` 决定（0 = 默认值，即 `wire.MinBudget` 的两倍；服务器拒绝更小的池并指出键和最小值）。大小规则：在默认 64 MiB 消息限制下，一条链路的最小值约为 262 MiB 接收（4·M + 6 MiB + 4 KiB），因此池从该值的两倍开始。设 K 为可能同时流式传输大型（8–64 MiB）结果的设备数；把接收大小设为 max(2·Rmin, K·Rmin) 加上余量——大型链路实测每条约 250–300 MiB，保守的 K × 462 MiB（一条链路的峰值接收阶段）在 4/16/64 台设备时未出现饥饿。大型结果链路上的 `ErrBudgetExhausted` 错误或强制重连意味着 K 超过了池所设定的容量。目前尚无按链路份额：当 K 不受限制时，少数大型传输可能延迟或饿死其他设备的结果；在支持多用户之前，计划加入按链路上限（Rmin）加小消息保留。

daemon 链路池并非整个进程预算。在默认 64 MiB 消息限制（M）下，活动所有权边界为：

| 部分 | 边界 | 计算 |
| --- | --- | --- |
| daemon 链路，wire | 约 1,286 MiB | 池 256 + 524 MiB（2·Smin、2·Rmin）加上 100 个套接字 ×（5 MiB + 64 KiB）= 506 MiB；每个套接字还有一条借用的入站消息 |
| worker 链路（自有固定池，默认 32 个套接字） | 约 6.1 GiB（6,278 MiB） | 780 MiB 的池 + 约 4,450 MiB（32 ×（5 MiB + 64 KiB + 一条借用的入站消息 2·M + 6 MiB + 4 KiB））+ 约 536 MiB（4 个共享推送许可，各覆盖一条大型出站消息（2·M + 6 MiB + 4 KiB））+ 512 MiB（小型出站更新（32 × 64 × 256 KiB）） |
| 调用路由器 | 512 MiB | 待处理请求 256 MiB 加上不同的缓冲更新 256 MiB（每个共享不可变克隆一次全局计费） |
| 会话服务（worker 链路一侧） | 约 4,649 MiB | 8 个读取回复 × 2·M = 1,024 MiB；32 × 96 MiB = 3,072 MiB（转换后的内联请求和排队的回复）；会话表、提示队列、回收和其他调度器簿记约 145 MiB；日志批次 (32 + 1) × 5.4 MiB ≈ 178 MiB；提供方报告约 230 MiB。boot 变更也可能保留租约丢失日志记录，直到其链路注册。见 `internal/controlplane/sessions/doc.go`。 |
| 会话观察流 | 约 888 MiB | 256 条流 × 各约 3.47 MiB：总线队列和正在交付的批次（2 × 272 KiB）、一个重放页（约 294 KiB）、正在转换的存储事件（256 KiB，若其 UTF-8 需要修复则再加 512 KiB）及其 JSON 编码（最多 1.5 MiB，位于最多约 1.9 MiB 的池化缓冲区中；SessionService 不压缩响应）；见 `internal/controlplane/sessions/bus.go` |
| Ledger | 约 2,095 MiB | `LedgerService`：4 个请求，其中至多 2 个读取会话的 ledger（各约 95 MiB），其他约 45 MiB = 280 MiB；3 个 ledger 写入槽位（包括检查、合并与冲突读取，以及会话的收集和 rebase）每个最多约 199 MiB，加上 4 个较轻的 changeset 请求每个最多约 36 MiB = 741 MiB；会话快照操作，一次 16 个，每个持有最多约 67 MiB 的设备结果和请求 = 1,072 MiB；快照队列低于 2 MiB；见 [ledger.zh.md](features/ledger.zh.md#内存占用) |

该表合计约 15.34 GiB（15,708 MiB）作为最坏情况下的活动所有权边界。RSS 度量常驻内存，并随工作负载和分配器行为而变化。该表不包括 SQLite、TLS 和内核缓冲区、操作临时空间以及运行时开销。把 `GOMEMLIMIT` 设为你可分配给服务器的 Go 内存预算，并为 Go 运行时之外的内存留出空间。在小型机器上，降低 `worker_connections` 以减少最坏情况的内存预算。在默认消息限制下，每增加一个 worker 套接字，worker 链路预算增加约 155 MiB（包括小型更新），会话服务增加约 104 MiB（内联操作、提示和日志记录）。交给总线的仅实时会话事件会计入每个观察者的队列（每个最多 256 KiB 负载），并计入观察流的数字。见 `internal/controlplane/gateway`、`internal/controlplane/workerlink`、`internal/controlplane/sessions`（doc.go 和 bus.go）以及 [`internal/controlplane/calls/DESIGN.md`](../internal/controlplane/calls/DESIGN.md)。

## 备份

控制面的状态是：

- SQLite 数据库（`db`）；
- 其旁的 `provider.key`（或 `provider_key_file`），没有它就无法解密已存储的提供方密钥；
- Library 对象存储：本地对象目录（数据库旁的 `library/`，或 `storage.local_dir`）或 S3 前缀；
- Ledger 仓库，数据库旁的 `ledger/<project_id>.git`。

把数据库与匹配的本地对象目录或 S3 前缀一起备份。为获得一致的备份，在复制它们之前停止控制面，并从同一备份恢复两者。包括提供方密钥和 Ledger 仓库。在容器中（`XDG_DATA_HOME=/data`），数据库、密钥、本地 Library 对象和 Ledger 仓库位于数据卷上的 `/data/circus/` 下。

从较旧备份恢复的控制面不知道在其之后签发的凭据：自那时起注册的机器会被拒绝（401）并停止，直到它们重新加入（见 [devices.zh.md](devices.zh.md#删除与吊销)）。

## 发布与部署

推送 `v*` 标签会将 Linux amd64 镜像发布到 GitHub Container Registry，并将 Linux 和 macOS 上 amd64 与 arm64 的 CLI 归档和 worker 包（见 [devices.zh.md](devices.zh.md#worker-服务)）发布到 [GitHub Releases](https://github.com/EricWvi/circus/releases)。该发布的 `SHA256SUMS` 和 `latest.json` 两者都列出：`circus update` 从 `assets` 安装 CLI，`circus worker install`（对于已安装的 worker 服务也由 `circus update` 运行）从与 CLI 版本匹配的发布的 `worker_assets` 安装 worker 包。

镜像从一个来源提供内嵌的 Web UI、API 和链路。把 `config.example.yaml` 复制为 `config.yaml`，在容器内设置 `listen: "0.0.0.0:8443"`，并把 `public_url` 设置为面向浏览器的来源。当 TLS 反向代理终止 HTTPS 时设置 `behind_proxy: true`。下面的端口映射用于运行在 Docker 主机上的代理。使挂载的配置可被 UID 65532 读取。对于 OIDC，你可以在容器环境中以 `CIRCUS_OIDC_CLIENT_SECRET` 传入客户端密钥。

```sh
docker run --rm --name circus -p 127.0.0.1:8443:8443 \
  --mount "type=bind,source=$PWD/config.yaml,target=/etc/circus/config.yaml,readonly" \
  --mount type=volume,source=circus-data,target=/data \
  ghcr.io/ericwvi/circus:latest
```

打开容器记录的设置链接，并在为该账户签发注册链接之前创建 Web 用户。

```sh
docker exec circus /usr/local/bin/circus server enroll-token create \
  --config /etc/circus/config.yaml --user owner@example.com --role both \
  --url https://circus.example.com
```

每个 CLI 归档中只有 `circus`，内嵌对应平台的 [ripgrep 16.0.0](../third_party/ripgrep/COPYING)。首次搜索文件时，daemon 通过原子重命名在状态目录下安装 `ripgrep/16.0.0/rg`，权限为 0755。每个 daemon 进程对已有副本校验一次 SHA-256，设备号、inode、大小或修改时间变化时重新检查。成功安装后，daemon 尝试删除其他版本的目录。daemon 需要能在该目录写入和执行文件。服务器镜像不运行 daemon，也不包含 ripgrep。

要安装 CLI，下载适用于你的操作系统和架构的归档，并把其中的 `circus` 二进制解压到你 `PATH` 上的目录。CLI 归档省略了 Web UI，因此从归档运行的 `circus server` 只提供 API。

```sh
tar -xzf circus-vX.Y.Z-linux-amd64.tar.gz
mkdir -p ~/.local/bin
install -m 0755 circus ~/.local/bin/circus
```

### 提供 Web UI

`task build:webui` 构建内嵌 Web UI 的 `bin/circus`，与发布镜像一样。把 `public_url` 设置为服务器的面向浏览器来源，用于 Origin 检查和设置链接。API 前缀 `/circus.v1.`、`/auth/` 和 `/v1/` 保留给 API 路由。`/assets/` 下缺失的文件以及带文件扩展名的缺失路径返回 404。其他缺失路径提供 `index.html` 以支持客户端路由。
