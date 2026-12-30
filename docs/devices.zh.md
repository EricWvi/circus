# 设备与 worker

[English](devices.md) | 中文

用户的机器承担两种角色，各自通过 `circus join` 注册并持有自己的凭据：

- **设备 daemon**（`circus daemon`），在机器上执行工具调用、附件传输、工作区准备以及 Ledger 和 memory 快照；
- **worker**（`worker/` 中的 TypeScript 程序），运行用户的 Claude Code 会话和 Codex agent。

远程 Codex agent 在其持有租约的 worker 上运行 app-server 并保存其线程历史。会话的设备通过一条经租约授权的隧道运行原生 exec-server。命令、文件编辑和项目指令使用设备的起始目录。短暂的连接中断可以在两分钟内恢复。如果执行环境在一轮进行中丢失，worker 会报告该被中断的轮次，会话会收到一条断开说明。

同一设备上使用不同提供方的远程 Codex agent 通过该设备的执行隧道轮流运行。提供方切换会等待当前轮次结束，然后为下一个提供方启动 app-server 并恢复其线程。

本页介绍如何以每用户服务的身份安装、运行、更新和移除这两者，CLI 保留的文件，以及机器被删除时会发生什么。注册本身见 [getting-started.zh.md](getting-started.zh.md)；术语见 [glossary.zh.md](glossary.zh.md)。

## 本地文件

CLI 将其本地文件保存在 XDG 目录中：凭据在 `$XDG_CONFIG_HOME/circus`（`daemon.json`、`worker.json`），daemon 状态在 `$XDG_STATE_HOME/circus`，后台命令输出在 `$XDG_CACHE_HOME/circus`。设置 `CIRCUS_HOME` 可将这三者一起移到同一个目录下（`$CIRCUS_HOME/config`、`$CIRCUS_HOME/state`、`$CIRCUS_HOME/cache`；相对值相对于工作目录）。它只改变 circus 自身的路径，因此 daemon 运行的工具仍看到通常的 XDG 默认值。每个启用的主会话快照位于该会话的起始目录中，在 `.circus/<session-name>/ledger/` 或 `.circus/<session-name>/memory/`。daemon 将其锁、所有权记录、清单和 memory 路径绑定保存在其状态目录下的 `snapshots/` 中。它将安装暂存在 `.circus/.snapshot-staging/` 下，并在需要时向 `.circus/.gitignore` 追加通配符 `*`，保留已有的规则。参见 [wire 协议](wire/ledger-snapshots.zh.md#会话-ledger-快照)。

凭据文件保存控制面 URL、principal ID、bearer token 以及可选的 CA bundle（`circus join --ca-file`）。它以 0600 模式写入一个 0700 目录，命令会拒绝读取 group 或其他用户可访问的文件。

worker 的数据目录 `<data>` 为 `$CIRCUS_HOME`，否则为 `$XDG_DATA_HOME/circus`，再否则为 `~/.local/share/circus`。安装的 agent 位于 `<data>/agents/`，`circus worker install` 管理的 worker 包位于 `<data>/worker/`。

## 设备 daemon 服务

在 `circus join` 之后，使用已安装的 `circus` 可执行文件将设备 daemon 作为每用户服务运行。服务立即启动，并在失败后重启。如果 daemon 无法加载其凭据，或控制面拒绝其凭据或握手，daemon 会记录原因并保持停止。每个 daemon 状态目录一次只接纳一个 daemon 进程。在不同状态目录中使用相同凭据的 daemon 会在控制面上互相取代。在同一状态目录中安装服务之前，先停止前台 daemon。

```sh
circus daemon install                   # optionally pass --credentials path
circus daemon status                    # includes the service file and log command
circus daemon stop                      # stop until the next boot/login or start
circus daemon start
circus daemon restart
circus daemon uninstall                 # stop and remove the service
```

- **Linux（systemd）**写入 `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/circus-daemon.service`。
  用 `journalctl --user -u circus-daemon.service -f` 读取日志。
  用户登录时服务启动，注销时停止。运行
  `sudo loginctl enable-linger <user>` 使其在开机时启动并在注销后继续运行。后续服务命令使用相同的 `XDG_CONFIG_HOME`。
- **macOS（launchd）**写入 `~/Library/LaunchAgents/com.github.ericwvi.circus.daemon.plist`。
  agent 在登录时启动，并将 stdout 和 stderr 写入
  `~/Library/Logs/circus/daemon.log`。

安装会记录当前 shell 中 daemon 的环境，包括 `PATH`、代理和 TLS 证书设置、XDG 目录、`CIRCUS_HOME`、`CIRCUS_NPM_REGISTRY`、`HOME`、`SHELL`、`USER` 和 locale 设置。它将 `CIRCUS_HOME` 和任何显式凭据路径解析为绝对路径。更改 daemon 的设置后，重新运行 `circus daemon install`。服务文件仅用户可读；代理变量按其设置值存储，包括其 URL 中的凭据。Bash 命令会从登录 Bash 启动文件重建其环境，使用 daemon 的 home、shell 和 `LANG`。

要让远程 Claude Code 读取 PDF，需要在设备上安装 Poppler：Debian 或 Ubuntu 运行 `apt-get install poppler-utils`，macOS 运行 `brew install poppler`。daemon 每次读取时都会在记录下来的 `PATH` 中查找 `pdfinfo`、`pdftoppm` 和 `pdftotext`，所以安装后无需重启。如果它们所在的目录不在这个 `PATH` 里，请在包含该目录的 shell 中重新运行 `circus daemon install`。参见[远程模式](features/remote-mode.zh.md#pdf)。

daemon 为远程 Codex 会话运行原生 Codex 执行器。它下载 worker 所固定的平台包，并在将可执行文件安装到 daemon 状态目录下的 `codex/` 之前检查其 SHA-512 完整性。七天未使用的版本会被移除。执行器以 daemon 用户身份运行，从该用户的 home 启动，并通过 stdio 通信。

| Daemon 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `CIRCUS_NPM_REGISTRY` | `https://registry.npmjs.org` | Codex 包的 HTTP(S) 基础 URL，可带镜像路径，不含 userinfo、query 或 fragment。重定向保持在同一 origin。 |
| `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`（或小写） | 未设置 | 下载代理设置。HTTP 代理可通过 CONNECT 隧道 HTTPS。主机、端口、IP 和 CIDR 排除规则生效，localhost 和回环地址直接连接。 |

设备 daemon 把主会话的附件复制到会话起始目录。副本在大小和 SHA-256 校验通过后，以只读文件（权限 0400）放在 `.circus/attachments/<id>/v<version>/<name>`，匹配的缓存副本会直接复用。模型上传附件无需审批。daemon 拒绝末段为符号链接的路径，在扫描路径、重新打开每个文件和提交之前都要求解析后的路径位于会话起始目录内。一次扫描最多 10000 个文件、10000 个目录和 100000 个条目。daemon 在发送内容前比对扫描指纹，提交前再检查一遍文件。见 [features/library-attachment.zh.md](features/library-attachment.zh.md#在会话中)。

浏览器可以下载[会话文件](features/files.zh.md)或把它保存为新附件。daemon 接受规范的绝对路径和相对于工作目录的路径，跟随符号链接（包括路径末段的链接）访问设备上任何可读的普通文件。每条连接同时允许一次浏览器传输。整个设备最多同时执行两次浏览器文件读取。阻塞的读取在重连后仍占用名额，直到文件系统调用返回。

主会话创建 agent 时，daemon 先检查 agent 的目录：相对的 `cwd` 从主会话的起始目录算起，跟随符号链接，确认结果是已有的目录。这个检查不需要 Git，也不创建任何文件。

项目设置里可选的初始化脚本用来准备新的 worktree。主会话每次在 Git 仓库里启动时，daemon 都会把这个脚本包装一层，写到仓库根目录下的 `.circus/worktree-setup.sh`；设置为空时则删除这个文件。circus 自己从不运行它：模型创建 worktree 后，按[主会话提示词](features/agent-issue.zh.md#主会话)的说明，在新目录里运行这个包装脚本。包装脚本导出 `CIRCUS_PROJECT_DIR`（安装脚本时所在的仓库根目录）和 `CIRCUS_WORKTREE`（运行时所在的目录），再用 `/bin/bash -c` 运行项目脚本。参见[工作区准备](wire/daemon-link.zh.md#工作区准备)。

## Worker 服务

worker 在一台通过 `circus join --role worker` 注册的机器上运行每个会话的 agent（目前是 Claude Code）。每个 release 都有按平台的包，`circus-worker-<tag>-<os>-<arch>.tar.gz`（`linux-amd64`、`linux-arm64`、`darwin-amd64`、`darwin-arm64`；连同其 SHA-256 摘要列在 release 的 `latest.json` 中的 `worker_assets` 下，以及 `SHA256SUMS` 中）。它需要 Node.js 24 或更高版本，以及同一 release 的 `circus` CLI（用于其进程守卫）。`circus worker` 将其安装为每用户服务，正如 `circus daemon` 对设备 daemon 所做的那样（Web UI 的 **Add device** 命令运行这些步骤）：

```sh
circus join --role worker   # paste the enrollment link
circus worker install       # download the package, install and start the service
circus worker status        # version, Node.js, service file and log command
circus worker stop          # stop until the next boot/login or start
circus worker start
circus worker restart
circus worker uninstall     # stop and remove the service and the packages (the store keeps its lock file)
```

`circus worker uninstall` 保留已安装的 agent 和凭据。

本地模式会话在本机、其工作目录中运行其内置工具。远程 Codex agent 使用所选设备上的原生执行服务器，通过 worker 和 daemon 链路到达。控制面在创建 agent 时固定模式。本地 agent 只在本机的 worker 上运行，并在其离线时等待；Codex agent 优先选择其最近一次租约的 worker 和提供方，然后选择任意 worker 上的该提供方。远程 agent 等待设备上线。参见 [architecture.zh.md](architecture.zh.md#本机模式)。

### 安装

`circus worker install` 在没有 worker 凭据时以及在开发构建中会拒绝执行（在开发构建中从源码运行 worker，参见 [worker/README.md](../worker/README.md)）。它像包的启动器那样查找 Node.js（`CIRCUS_NODE`，否则 `PATH` 上的 `node`），检查其为 24 或更高版本，并按找到的方式记录到服务中：Homebrew 的 `/opt/homebrew/bin/node` 和系统路径是指向升级后版本的链接。只有位于每 shell 或临时位置（fnm 的 `fnm_multishells` 链接、`$XDG_RUNTIME_DIR`、临时目录）的路径才会被解析为其指向的可执行文件。它从不安装 Node.js。固定版本的路径（nvm 的 `~/.nvm/versions/node/<version>/bin/node`）按找到的方式保留，因此移除该版本会使 worker 停止；此时 `circus worker status` 会说明记录的 Node.js 已不存在，重新运行 `circus worker install` 会记录当前的版本。

它从该 release 下载与自己版本和平台对应的包，对照 release 的 `latest.json`（`worker_assets`，即 `circus update` 信任的清单）中的 SHA-256 摘要进行检查，并将其解压到一个临时目录，然后重命名为 `<data>/worker/<version>/`。已存在于该处的版本会对照解压时记录的其文件摘要进行检查，仅在文件改变时重新下载。一旦服务运行新包，`install` 会移除其他版本。安装、更新和卸载在读取或更改服务文件或包之前，会在该目录中获取一个锁。`circus update` 和 `circus worker uninstall` 作用于服务文件所记录的安装：其 `<data>` 由服务文件持有的 `CIRCUS_HOME`、`XDG_DATA_HOME` 和 `HOME` 推导而来，无论调用 shell（cron、ssh、daemon 的 Bash 工具）设置了什么；并且当服务文件运行的不是该存储中的包（而是你自己的程序）时，它们会拒绝并说明原因。`circus worker install` 使用 shell 的 `<data>` 并保持另一个存储不动，因此在更改 `CIRCUS_HOME` 或 `XDG_DATA_HOME` 之后，先运行 `circus worker uninstall` 再重新安装；遗留的存储不会被任何东西移除，你可以自行删除它。

服务运行包的启动器 `<data>/worker/<version>/circus-worker`，并设置 `CIRCUS_NODE` 和 `CIRCUS_BIN`（安装时的 `circus`），加上 daemon 服务记录的相同 shell 设置（`PATH`、`CIRCUS_HOME`、`HOME`、`USER`、`SHELL`、locale、XDG 目录、TLS 证书位置以及代理变量 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY` 及其小写形式；worker 使用它们进行 agent 下载，Claude Code 继承它们），以及 worker 自身的设置（当设置时：`CIRCUS_WORKER_MAX_SESSIONS`、`CIRCUS_WORKER_LOG_LEVEL`、`CIRCUS_WORKER_IDLE_SECONDS`、`CIRCUS_NPM_REGISTRY`、`CLAUDE_CONFIG_DIR`，以及 Node.js 自身的 TLS 设置 `NODE_EXTRA_CA_CERTS` 和 `NODE_USE_SYSTEM_CA`；不记录 `NODE_OPTIONS`）。代理变量按设置值存储在服务文件中，包括其 URL 中的凭据；该文件仅用户可读，且不写入其他机密内容。重新运行 `circus worker install` 以更改其中任何一项。它在失败后重启（systemd `Restart=on-failure`，launchd `KeepAlive`），停止它只会向 worker 发信号，worker 会结束其 Claude Code 进程并释放其租约；管理器在 30 秒后杀死剩余进程。

- **Linux（systemd）**写入 `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/circus-worker.service`
  （`KillMode=mixed`、`TimeoutStopSec=30`）。用 `journalctl --user -u circus-worker.service -f` 读取日志。
  与 daemon 一样，`sudo loginctl enable-linger <user>` 使其在注销后继续运行。
- **macOS（launchd）**写入 `~/Library/LaunchAgents/com.github.ericwvi.circus.worker.plist`
  （`ExitTimeOut` 30），并记录日志到 `~/Library/Logs/circus/worker.log`。

### 手动运行包

要在没有服务的情况下运行包：

```sh
tar -xzf circus-worker-<tag>-<os>-<arch>.tar.gz   # unpacks circus-worker/
circus-worker/circus-worker
```

`circus-worker/circus-worker` 查找 Node.js（`$CIRCUS_NODE`，否则 `PATH` 上的 `node`），当其缺失或低于 24 时，会以清晰的错误信息和下方的终态状态失败，并将原因写入停止文件（仅当设置了 `CIRCUS_WORKER_STOP_FILE` 时）；它可以被符号链接到 `PATH` 上。该包包含构建后的 worker 及其生产依赖，不含任何平台相关的内容：仅普通文件和目录，因为 `circus worker install` 不接受其他任何内容。

### 设置

worker 从 `$CIRCUS_HOME/config/worker.json` 读取 `circus join` 写入的凭据，或从 `$XDG_CONFIG_HOME/circus/worker.json` 读取，默认值为 `~/.config/circus/worker.json`。

| 环境变量 | 默认值 | 取值 |
| --- | --- | --- |
| `CIRCUS_WORKER_MAX_SESSIONS` | `16` | 1 到 64 的整数。每个持有的会话使用一个 CLI 进程。 |
| `CIRCUS_WORKER_LOG_LEVEL` | `info` | `debug`、`info`、`warn`、`error` |
| `CIRCUS_WORKER_IDLE_SECONDS` | `3600` | 1 到 86400 的整数。当控制面请求时（`ReleaseIdle`），空闲会话可以提前释放，以为排队会话腾出 worker 或提供方槽位。 |
| `CIRCUS_BIN` | `PATH` 上的 `circus` | 提供 `internal exec-guard` 的 `circus` 二进制 |
| `CIRCUS_HOME` | 未设置 | 将凭据（`config/`）、安装的 agent（`agents/`）和 `circus worker install` 管理的包（`worker/`）移到一个目录下 |
| `XDG_DATA_HOME` | `~/.local/share` | 当 `CIRCUS_HOME` 未设置时，安装的 agent 位于 `$XDG_DATA_HOME/circus/agents`，worker 包位于 `$XDG_DATA_HOME/circus/worker` |
| `CIRCUS_NPM_REGISTRY` | `https://registry.npmjs.org` | 下载 agent 包的 npm registry（布局相同的镜像）；摘要检查相同 |
| `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`（或小写） | 未设置 | agent 下载的代理，按 Go 的 `http.ProxyFromEnvironment` 选择（参见 [worker/DESIGN.md](../worker/DESIGN.md#agents)） |
| `CIRCUS_NODE` | `PATH` 上的 `node` | 启动器运行的 Node.js（24 或更高版本） |
| `CIRCUS_WORKER_STOP_FILE` | `<data>/worker-state/stop.json` | worker 及其启动器留下终态停止原因的文件绝对路径；`circus worker install` 会记录它 |

一个 worker 默认最多持有 16 个会话（`CIRCUS_WORKER_MAX_SESSIONS`，1–64），每个持有的会话一个 CLI 进程。空闲会话默认最多保持其租约 3600 秒（`CIRCUS_WORKER_IDLE_SECONDS`，1–86400）。真实轮次和用户操作会重置空闲计时器；控制面重启后，重新发送的输入通知也会启动一个完整的空闲期，即使没有要接收的输入。缓存保活请求不改变空闲计时器；保活开启期间计时器暂停，因此 worker 会保留 CLI（确切规则见 [wire/turns.zh.md 的 "States"](wire/turns.zh.md#状态)）。当排队会话需要 worker 或提供方槽位时，控制面可以要求提前归还空闲租约。它会在重试未答复的请求之前，先尝试尚未询问过的合格租约，每一步都优先选择没有 hold 的租约。被释放的会话可以在下一次输入时恢复。

Claude Code 保留 worker 的 `HOME`，将 `CLAUDE_CONFIG_DIR` 设为 `<data>/claude-config`。每个 CLI 都从租约提供方获取凭据和端点变量，不使用本机的登录（参见 [worker/DESIGN.md](../worker/DESIGN.md#providers-and-the-launch-environment)）。

### worker 上的 Claude Code

worker 不随附任何 agent。在 Web UI 的 `/devices` 页面上 worker 所在行安装 Claude Code（`MachineService.SetWorkerAgent`）：worker 从 npm registry 下载其 release 固定的 Claude Code 版本（其 Agent SDK 的 CLI 版本），对照 worker 内建的、来自 `package-lock.json` 的 sha512 摘要进行验证，并将其安装到 `<data>/agents/claude-code/<version>/`；Web UI 显示进度。在此之前，其会话以 "agent not installed" 等待。当 worker 持有一个运行该 agent 的会话租约时，控制面拒绝卸载；而 worker 自身仅在其持有的所有会话都不再运行 Claude Code 时才卸载；它只移除 `<data>/agents/claude-code/`，绝不碰你自己的 Claude Code 配置和登录（`~/.claude`、`CLAUDE_CONFIG_DIR`）。升级到固定另一 Claude Code 版本的 release 的 worker 会将旧安装显示为过时，并在你选择 **Update** 之前不运行任何东西。被停止或崩溃中断的 agent 安装会在 `<data>/agents/` 下留下一个临时目录，在下次启动时移除。`CIRCUS_NPM_REGISTRY` 替换 registry，`HTTPS_PROXY` / `NO_PROXY` 适用于下载。

每个 worker 的 Claude Code 使用在 `/devices` 上为其选择的模型提供方；新的选择适用于该 worker 下一次接手的会话。

### 终态停止与停止文件

无法工作直到某事物被修复的 worker 会像 daemon 一样以终态状态永久停止，情形包括：控制面自身拒绝其凭据（控制面标记为自己的 401 或 403，`Circus-Auth: rejected` 或 `revoked`，或 Hello 被拒绝；来自其前方代理或 WAF 的相同状态会重试）、控制面不接受此 worker 构建（不兼容的 Welcome）、其凭据或某项设置（包括 `CIRCUS_NPM_REGISTRY`）缺失或无效，以及来自启动器的 Node.js 缺失或低于 24。在 Linux 上这是退出状态 78，unit 不会重启（`RestartPreventExitStatus=78`）。launchd 的 `KeepAlive` 只能在退出失败（`SuccessfulExit` 为 false）时重启或完全不重启；它无法豁免某一个状态。因此在 macOS 上终态状态是 0，与 daemon 相同，其他所有失败以 1 退出并会被重启。

在此类停止之前，worker（或其启动器）会将原因写入其停止文件，并在启动时删除该文件：`circus worker install` 将文件记录为服务中的 `CIRCUS_WORKER_STOP_FILE`（安装 shell 的 `<data>/worker-state/stop.json`），因此无论服务管理器自身环境添加了什么，worker、其启动器和 `circus worker status` 都使用同一文件。它以 0600 模式原子写入，且仅在缺失时创建其自身目录（0700）。`circus worker status` 在两个系统上都读取它，并说明该做什么。被普通 `kill` 停止的 worker（在 macOS 上也以 0 退出）不会写入任何内容，也不会被报告为被拒绝。`circus join --role worker`（会重启服务）和 `circus update` 会再次启动它。

worker 以 JSON 行记录到 stderr，并在收到 SIGTERM 或 SIGINT 时优雅关闭：它停止进行中的安装、停止接取租约、关闭每个查询、释放每个租约并关闭链路，在 15 秒内完成。

## 删除与吊销

`circus server device list --config config.yaml` 和 `circus server worker list
--config config.yaml` 显示每台机器的所有者邮箱。使用 `circus server device
revoke --user <email> <name> --config config.yaml` 或相应的
`worker revoke` 命令来吊销一个身份并为该用户释放其名称；
名称匹配忽略 ASCII 大小写。已登录用户可通过 Web UI 设备页面上行菜单中的 **Delete…** 对自己的设备和 worker 执行相同操作（`MachineService.DeleteDevice` 和 `DeleteWorker`）。删除与吊销一样，会吊销凭据（活跃链路会在下一次凭据检查时关闭，在数秒内，其上运行的会话会失败）、释放名称、使设备上的项目位置显示为已移除，并丢弃 worker 的提供方选择及其 integrator 授权；同一机器上的另一角色不受影响。

当控制面证明它以这种方式吊销了某个凭据时（一个带有 `Circus-Auth: revoked` 标记、并在 `Circus-Principal` 中指明被吊销身份的 403），以已安装用户服务身份运行的 daemon 或 worker 会自行移除：它移除其 systemd unit 或 launchd agent 并删除其凭据文件，然后以终态状态停止。它仅在以下情况下这样做：指明的身份是自己的、已安装服务仍然读取该凭据文件、且该文件仍持有它运行时所使用的凭据；在另一次 join 在那里写入新凭据之后，服务和文件都属于新凭据并保持不变。worker 在其仍持有该凭据时由 `circus internal worker-rejected` 执行此操作。worker 包和已安装的 agent 保留；`circus worker uninstall` 移除包，已安装的 agent 在那之后也保留。前台运行的 daemon 或 worker 仅在同一证明下、且文件仍持有其运行时使用的凭据时才删除其凭据文件，然后停止；它从不更改服务。当同一角色的已安装服务读取该文件时，前台进程将其留给该服务，该服务在获得相同证明时进行清理；当该服务停止时，文件保留，再次 join 会替换它（当它属于另一个控制面时使用 `--force`）。控制面不认识的凭据（401、`Circus-Auth: rejected`，例如它运行在空数据库、另一个数据库或恢复的数据库上）只会停止 daemon 或 worker，不删除任何东西：修复控制面并再次启动它。

比其控制面更新的 daemon 会一直重试一个被吊销的凭据，直到服务器更新以识别其认证拒绝。

## 更新

运行 `circus update` 安装最新的 CLI release。它在替换可执行文件之前验证下载的 SHA-256。当 GitHub 的最新 release 比你的旧时，使用 `circus update --force` 安装较旧的 release。`circus update` 在替换服务所用的可执行文件时，会重启正在运行的 daemon 服务。在 Linux 上，`circus update` 可能会启动一个以退出状态 78 自行停止的服务，即使随后执行过 `circus daemon stop`。

`circus update` 在替换 worker 服务运行所用的 `circus`（`CIRCUS_BIN`）时，会先下载、验证并解压新 release 的 worker 包（在存储的锁下进行，并一直持有到结束）；如果失败，则不更新任何东西。然后它替换二进制，并将 worker 的服务文件指向新包，保留其记录的设置。只有当每个服务文件都就位后，它才请求重启，一次性全部请求且不等待它们，因此由 worker 或 daemon 内的 Bash 工具运行的 `circus update`（会被重启杀死）仍会让两个服务都留在新二进制上。在 systemd 上，这是一条 `systemctl --user try-restart --no-block circus-worker.service circus-daemon.service`（worker 在前；对于自行停止的 unit，前面加一条 `start --no-block`）：systemctl 依次请求每个 unit 的 job 而不等待任何一个，因此两者之间只有一个请求。在 macOS 上，没有排队的重启，由一个位于其自身会话中的 helper 完成，为两者启动一次：它从其新 plist 重新加载 worker（bootout，最多等待卸载 45 秒，长于 worker 的 30 秒优雅停止，然后 bootstrap，卸载失败后也执行），并用 `launchctl kickstart -k` 就地重启 daemon，与之前一样（其 plist 不变）。helper 将每个结果记录到 `~/Library/Logs/circus/reload.log`，因为启动它的进程可能已不在。已停止的服务保持停止。`circus update` 不等待重启：它说明已请求重启，并要用 `circus worker status` 和 `circus daemon status` 检查，其中永久停止的 worker 会说明原因（其停止文件）。失败的请求是错误的；覆盖了两个服务的请求只报告一次，并指明两者。不会回滚任何东西，之前的 worker 版本保留安装直到下一次切换或安装（旧 worker 可能在其重启完成之前使用它）。失败的切换会恢复服务文件，不删除任何东西并使命令失败；当 CLI 已是最新但 worker 服务运行另一版本时，`circus update` 会完成切换。`circus join --role worker` 会重启读取被替换凭据的 worker 服务。

### 从 Web 更新

控制面在启动时以及每六小时读取最新 release 清单（服务器配置中的 `release_check`；参见 [operations.zh.md](operations.zh.md#配置)）。它会为在线且以已安装服务身份运行、版本为较旧 release 的设备或 worker 的卡片上提供更新，并且每台机器最多保留一个更新。启动一个更新会向机器的一个在线角色（daemon 优先）发送 `UpdateMachine`，由其运行 `circus update`；当机器的某个角色以至少目标版本连接时更新完成，当执行器报告错误或先到截止时间时失败。参见 `internal/controlplane/updates` 和 [wire/daemon-link.zh.md 的 "Machine updates"](wire/daemon-link.zh.md#机器更新)。
