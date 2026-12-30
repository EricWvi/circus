# 安全模型

[English](security.md) | 中文

本页描述代码当前实现的安全模型。circus 是早期、单用户软件：在将控制面暴露给其他任何人之前，请阅读末尾的 "Limits"。无法在代码中确认的陈述标记为**未验证**。

## 身份与凭据

| 谁 | 凭据 | 在哪里检查 | 存储形式 |
| --- | --- | --- | --- |
| Web 用户（人类） | 密码，或 OIDC 登录 | `internal/auth`（`WebService`） | bcrypt 哈希；OIDC issuer/subject 绑定 |
| 浏览器 | 会话 cookie | 每次 Connect 调用和 Web HTTP handler | cookie token 的 SHA-256 |
| 第一个用户（设置） | 启动日志中的 setup token | `AuthService.Setup` | 仅在内存中的哈希，每次服务器运行 |
| 设备（daemon 角色） | 长期 bearer token | `/v1/link/daemon` 的链路升级 | SQLite 中的 SHA-256；机器 `daemon.json` 中的明文 |
| Worker（worker 角色） | 长期 bearer token | `/v1/link/worker`、Ledger 和调用 RPC 的链路升级 | SQLite 中的 SHA-256；机器 `worker.json` 中的明文 |
| 正在加入的机器 | 一次性注册 token | `Enroll` | SQLite 中的 SHA-256 |

### Web 用户

本节中所有内容的数字和配置在 [operations.zh.md](operations.zh.md#首次启动与超级用户) 及其后的各节中。

- **设置。** 第一个用户通过设置链接创建，服务器在没有超级用户的启动中记录该链接。token 仅以内存中的哈希存在，每次重启都会改变，并且在超级用户存在后不可用。它是 circus 记录的唯一机密：在设置完成之前，请将日志视为敏感信息。
- **密码**是 bcrypt 哈希。失败的尝试按邮箱和 IP、以及单独按 IP 进行速率限制，bcrypt 的工作量有界。
- **OIDC**（可选）使用 PKCE、state 和 nonce，并且只接受已验证的邮箱。使用已验证邮箱但不匹配任何用户的 OIDC 登录会创建一个新的普通用户，因此身份提供方允许登录到已配置客户端的每个人都会获得一个账户。circus 信任身份提供方仅在账户拥有该邮箱时才将其标记为已验证。
- **浏览器会话**是保存在 HttpOnly、SameSite=Lax cookie（除非 `dev_insecure`，否则为 Secure）中的随机 token，具有空闲和最长生命周期；仅存储其哈希。
- **跨源请求。** 配置了 `public_url` 时，Connect API 会核对请求携带的 Origin。未配置时，Connect API 不检查 Origin，SameSite=Lax cookie 是针对跨站请求的唯一保护。对于任何超出回环的部署，请设置 `public_url`。终端 WebSocket 则始终检查 Origin（见[交互式终端](#交互式终端)）。

### 机器凭据

- **注册。** 已登录用户（`MachineService.CreateEnrollLink`）或具有数据库访问权限的管理员（`circus server enroll-token create`）签发一个短期链接，其中为每个角色持有一个一次性 token。`circus join` 在一个事务中将其兑换为身份和长期 token。每种 token 失败（未知、已使用、已过期、角色错误）都是相同的错误。token 生命周期以及未使用 token 和活跃机器的每用户限制在 [operations.zh.md](operations.zh.md#机器与注册) 中。
- **重新加入。** 任何加入都会替换该用户同角色且报告相同机器 ID 的离线设备或 worker（每台机器一个）；当该设备或 worker 在线时会被拒绝。替换它只是为 token 本来就能注册的身份释放一个槽位和一个名称；复制到另一台机器的机器 ID 在两者都在线时会显示为重复机器。重新加入链接还会指明它替换的设备和 worker，无论其在哪里运行；该决定在链接签发时做出，绝不基于加入机器报告的内容。
- **长期 token** 是随机的、base64url 编码的，仅以 SHA-256 哈希存储并以常数时间比较。它们从不出现在日志或错误字符串中。在机器上，它们位于以 0600 模式写入 0700 目录的凭据文件中；CLI 拒绝 group 或其他用户可读的文件。没有链接参数时，`circus join` 从 stdin 读取链接（在终端上无回显提示），从而使其不进入进程列表和 shell 历史。
- **机器报告的事实**（机器 ID、主机启动 ID、主机名、OS 用户、OS、版本）被记录用于显示、用于关联机器的两个角色以及用于选择用户的哪个身份被加入替换，绝不是授权的输入。
- **监听模式。** `circus join --listen` 写入一个带其生成的配对 token 的待处理凭据。控制面通过用该 token 调用机器的 `ListenerService.Pair` 进行配对，并将新身份的长期 token 交给它；配对 token 在第一次用长期 token 认证的链路时被丢弃。控制面用提供方密钥（AES-256-GCM，绑定到 principal）密封该长期 token，以便在每次拨号时出示。token 以常数时间比较。参见 `proto/circus/v1/listen.proto`。

目前还没有每机器密钥对；auth 包将它们记为 bearer token 层的计划替代。

### 吊销

在 Web UI 中删除设备或 worker（或 `circus server device|worker revoke`）会在一个事务中吊销其凭据并软删除身份；其活跃链路会在数秒内关闭。被控制面证明已吊销的 daemon 或 worker（一个带有 `Circus-Auth: revoked` 标记、并指明其自身身份的 `403`）会删除其凭据文件，以及在其作为服务运行时的服务；仅控制面不认识的凭据会停止它而不删除任何东西。完整规则见 [devices.zh.md](devices.zh.md#删除与吊销)。

## 信任边界

**控制面**受其他所有部分信任。它可以：

- 读取每个用户的项目、transcript、view event 和 Library 条目；
- 解密每个模型提供方的机密（它持有 `provider.key`）；
- 向任何已连接的设备发送任何设备调用，从而在每个已注册的机器上以运行其 daemon 的用户身份运行命令。

操作控制面的任何人，以及任何能读取其数据目录和 `provider.key` 的人，也拥有这种能力。

**设备 daemon** 可以：

- 运行控制面发给它的每个设备调用，具有运行它的用户的本地权限；它本身不授权调用；
- 为其会话按控制面命令进行的传输读写附件内容。

它无法看到其他设备、其他用户的数据、会话的 transcript 或提供方机密。其链路传输该设备的调用和结果、job 事件、文件、Codex 隧道流量，以及终端指令、状态和订阅的输出。

**worker 凭据**可以：

- 获取控制面提供给它的其用户会话的租约，并在租约的 epoch 下运行每个会话操作；
- 在租约会话的每次 CLI 启动时，接收租约提供方的启动环境，包括其 key 或 token；
- 向其用户的任何设备提交设备调用，无论是否有会话（`circus call` 正是使用这一点）；
- 为其租用的主会话列出、读取和上传附件；
- 打开、检查、合并和丢弃其用户项目的 Ledger changeset（`circus ledger`）；合并它未打开的 changeset 以及会话的 changeset 需要 integrator 授权。

它无法到达另一个用户的设备、会话、提供方或 Library。每个会话操作都在与其效果相同的事务中检查 fence（会话、epoch、worker、boot、连接）。

**Web 用户**只能看到并更改自己的项目、会话、机器、提供方和 Library 条目；每个请求都通过调用者解析其对象，否则答复 `NOT_FOUND`。超级用户也不例外：例如 `ListDevices` 只列出调用者自己的设备。

## 工具执行

### 工具在哪里运行

本地会话在 worker 的机器上执行内置工具，该机器也是会话的设备。远程 Claude Code 会话使用设备调用。远程 Codex agent 在一条由控制面授权的隧道上使用设备 daemon 的原生执行服务器，该隧道在 worker 对该设备的远程 Codex 租约的整个生命周期内有效。参见 [architecture.zh.md](architecture.zh.md#本机模式)。

### 权限模式、批准与授权

每个会话在创建时选择一个 Claude Code 权限模式（无则为 `auto`）：`auto`、`default`、`acceptEdits`、`dontAsk` 或 `bypassPermissions`。Claude Code 同时应用会话权限模式、机器托管策略和 worker 显式传入的 SDK 选项，包括工具权限、权限回调和钩子。本地和远程会话均使用 `settingSources: []`。来自用户、项目和本地设置的拒绝规则、询问规则和钩子均不生效。在 `auto` 中，Claude Code 自己的分类器决定哪些调用无需询问即可运行（Web UI："Runs what it judges lower-risk, blocks the rest, rarely asks"）；分类器是 Claude Code 的一部分，不是 circus。`bypassPermissions` 运行拒绝规则和 hook 不阻止的每个调用。计划模式不可用：worker 移除 `EnterPlanMode` 和 `ExitPlanMode` 工具，并且不接受 `plan` 作为模式。worker 启动时始终设置 `allowDangerouslySkipPermissions`，以便主会话稍后切入绕过权限模式。该标志本身不会授予权限。切换影响后续检查，已在等待的审批保持不变。

如果 Auto 分类器、`dontAsk`、拒绝规则或钩子在 `canUseTool` 之前拦下调用，circus 不会发起审批。模型收到 Claude Code 原本的工具结果。

当 Claude Code 通过 `canUseTool` 询问 worker 是否允许需要**审批**的工具调用时，worker 向控制面请求审批，立即拒绝调用，并告诉模型获批后才能重试。用户在 Web UI 中批准或拒绝。批准会创建一个**授权**和一个重试该调用的输入。worker 只有在 `ConsumeGrant` 原子地消费了收到重试消息的那一轮中匹配的工具授权时才允许调用在授权下运行。待处理审批没有时限，授权随重试轮次结束而作废，每个会话最多各 32 个。

授权是一次性的，匹配该工具的下一个具有相同匹配键的调用，匹配键并不总是整个输入。键是以下内容的 SHA-256：原样的 Bash 或 PowerShell 命令；Write、Edit、MultiEdit 和 NotebookEdit 的绝对路径（该路径下的任何内容）；WebFetch 的 URL 和 WebSearch 的查询；Glob 的 `pattern` 和 `path`；Grep 的 `pattern`、`path`、`glob` 和 `type`；Agent 的 `subagent_type`（发送到该 subagent 类型的任何提示）。MCP 工具和其他工具使用整个输入的规范 JSON。完整表格在 [worker/DESIGN.md](../worker/DESIGN.md#approvals) 中。

### 会话附件

主会话未归档、工作目录就绪且设备在线时，已登录的会话所有者可以预览、下载或保存运行设备 daemon 的操作系统用户能读取的任何普通文件。绝对路径和符号链接可以访问工作目录之外的文件。下载的内容发往浏览器。保存后，会话的模型可以访问这份用户附件。这些请求无需 worker 租约。

`attachment_upload` 是主会话把本地文件或文件夹发布为附件的工具，它在任何权限模式下（包括 `bypassPermissions`）都不需要审批，改由会话设备上的 daemon 加以限制：daemon 扫描路径、重新打开每个文件和提交之前，路径解析后都必须位于会话起始目录内，因此符号链接无法把上传引到目录之外。其他位置的文件必须先复制进来，执行复制的 Bash 命令照常经过 Bash 的审批。一次扫描最多 10000 个文件、10000 个目录和 100000 个条目，只接受普通文件和目录。daemon 在发送内容前检查扫描指纹，提交前再检查一遍文件。agent 没有附件工具。下载在校验大小和 SHA-256 后，以只读副本（权限 0400）放在 `<cwd>/.circus/attachments/` 下。

### CLI 内的模型凭据

每个 Claude Code CLI 在其环境中以租约提供方的变量启动，并带有 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`；在此之前，worker 会移除其继承的每个凭据、端点和模型变量。Claude Code 对模型运行的工具隐藏 API key 和 auth token；提供方的自定义变量、base URL 和模型别名变量对它们保持可见，因此像 `env` 这样的工具可以将它们打印到 transcript 和会话事件中。worker 只记录提供方 ID 和变量数量。参见 [worker/DESIGN.md](../worker/DESIGN.md#providers-and-the-launch-environment)。

## 交互式终端

[终端](features/terminal.zh.md)以 daemon 所属操作系统用户的权限运行 shell。登录该账户的人本来就能让 agent 在设备上执行命令，因此打开终端无需额外确认。终端 WebSocket 始终要求浏览器会话 Cookie 和 Origin。配置了 `public_url` 时，Origin 必须与它完全一致。未配置时，Origin 的主机名和端口必须与请求的 Host 头一致。代理可以终止 TLS，因此协议可以不同。服务器对每次操作都检查归属，每 30 秒复查一次浏览器会话。浏览器会话过期或被吊销后，服务器以状态码 1008 关闭 WebSocket。与 `WatchSession` 流一样，WebSocket 约一小时后（上下浮动 10%）也会关闭，页面随后重新连接。circus 不持久化终端输入输出，也不将它们写入日志。模型看不到终端，但程序仍能修改模型之后可能读取的文件。

## 传输

服务器以三种模式之一运行：使用 `tls_cert` 和 `tls_key` 的 TLS；在 TLS 反向代理之后的明文（`behind_proxy`）；或用于开发的明文（`dev_insecure`）。

仅当两端在同一台机器上（`internal/loopback`）时才允许明文：`dev_insecure` 服务器必须监听回环地址，客户端仅对回环主机接受 `http://` 控制面 URL，同时检查名称和实际绑定或拨号的地址。`dev_insecure` 还会从浏览器 cookie 中去除 Secure 标志。客户端用系统根证书或授予 `circus join --ca-file` 的 CA bundle 验证控制面。

监听模式是例外：机器的监听器提供明文 HTTP，控制面通过 `http://` 或 `https://` 拨号它。在 HTTP 上，长期 token 以明文传输；请使用可信网络，或在监听器前放置支持 WebSocket 的 HTTPS 反向代理。

两条机器链路都通过 WebSocket 运行，bearer token 位于升级请求的 `Authorization` 头中，在升级前检查。worker 到控制面的链路从不使用代理（agent 下载会使用）。机器更新和 CLI 自身的更新对照 release 的 `latest.json` 验证它们下载内容的 SHA-256；worker 对照构建时固定的 sha512 摘要验证 Claude Code。

## 静态机密

- **提供方机密**（API key、OAuth token 和自定义变量值）用 AES-256-GCM 密封：每次写入一个随机 nonce，以提供方 ID 作为附加数据，因此移动到另一提供方的密封 blob 无法打开。密钥位于其自己的文件 `provider.key` 中，绝不在数据库中，并且也密封监听模式机器的长期 token。其大小和模式规则，以及为什么必须与数据库一起备份，在 [operations.zh.md](operations.zh.md#模型提供方密钥) 中。Web UI 仅显示 key 或变量值的最后四个字符。
- **Token**（注册、长期、浏览器会话）以 SHA-256 哈希存储。
- **S3 凭据**位于一个单独的 JSON 文件中，该文件必须是私有的普通文件（模式 0600 或更严格）。
- **OIDC 客户端机密**可以来自 `CIRCUS_OIDC_CLIENT_SECRET` 而不是配置文件。
- **服务文件**（daemon 和 worker 的）仅用户可读。它们按设置值持有代理变量，包括代理 URL 中的凭据，不含其他机密内容。
- **日志。** 会话服务从不记录消息或输入文本、transcript 条目、工具输入或输出、批准文本、事件 payload、提供方机密、base URL 或自定义变量名（`internal/controlplane/sessions/doc.go`，"Logging"）。

## 资料空间与附件预览

Web UI 通过 `GET /v1/library/items/{item}/preview` 预览资料空间文件，通过 `GET /v1/sessions/{session}/attachments/{attachment}/preview` 预览附件。两者都可用可选的 `path` 指定文件夹内的文件，附件端点还可用 `v` 指定版本。每个端点都：

- 需要已登录的浏览器会话；
- 通过嗅探内容而非名称来确定内容类型：PNG、JPEG、GIF 和 WebP 按其签名，SVG 按其根元素，否则仅对不含 NUL 字节的有效 UTF-8 作为 `text/plain`；其他任何内容都被拒绝（415）；
- 图像上限为 20 MiB，SVG 上限为 5 MiB，文本截断为 1 MiB；
- 发送 `Content-Security-Policy: sandbox; default-src 'none'`（SVG 另加 `style-src 'unsafe-inline'`）、`X-Content-Type-Options: nosniff` 和 `Cache-Control: private`。

Web UI 仅通过来自 `blob:` URL 的 `<img>` 显示图像（包括 SVG），从不作为页面中的标记。它将 Markdown 渲染为不受信任内容：原始 HTML 显示为文本，图像不加载（显示其替代文本和 URL），链接在新标签页打开，图表保持为代码。下载以附件形式提供并带有 `nosniff`。Ledger 决策正文按相同的不可信规则渲染（[web/DESIGN.md](../web/DESIGN.md#ledger-page)）。

## 限制

- circus 是为单用户和快速迭代构建的。一个控制面上的多个用户共享全局预算（每个用户最多获得 router 预算的一半；两个用户就能填满默认的 worker 连接上限）。
- 控制面及其操作者完全受信任；transcript 或工具输出相对于服务器没有端到端保护。
- worker 凭据可以在其用户的每台设备上运行命令。像保护设备本身一样保护 worker 凭据以及持有它的机器。
- 批准仅在权限模式和 Claude Code 的 hook 将调用路由通过它们时守护工具使用；`bypassPermissions` 会跳过它们。
- **未验证：** 自动模式分类器的决定是否可能被模型读取的内容影响（提示注入）是 Claude Code 的一个属性，此处未评估。
