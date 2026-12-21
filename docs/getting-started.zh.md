# 入门

[English](getting-started.md) | 中文

本页在一台机器上运行 circus：回环上的明文控制面、一台同时注册为设备和 worker 的机器，以及 `circus call` 调试客户端。最后是监听模式，其中控制面改为连接机器。

关于各部分是什么，请先读 [architecture.zh.md](architecture.zh.md)。关于将 daemon 和 worker 作为服务运行，参见 [devices.zh.md](devices.zh.md)；关于真实部署，参见 [operations.zh.md](operations.zh.md)。

## 构建

从源码构建需要 [development.zh.md](development.zh.md#要求) 中列出的工具。设置页面和 Web UI 的其余部分仅由 `task build:webui` 嵌入；`task build` 构建一个只提供 API 的服务器。

```sh
npm ci
task build:webui   # bin/circus with the embedded Web UI
```

下文的 `circus` 指 `./bin/circus`。

## 在回环上试用

三个终端和一台机器就够了：回环上的明文控制面、注册的设备 daemon 和 `circus call`。

```sh
# Terminal 1: write a local server config (plaintext, loopback only).
mkdir -p .tmp
cat > .tmp/config.yaml <<'YAML'
listen: 127.0.0.1:9543
db: .tmp/circus.db
dev_insecure: true
public_url: http://127.0.0.1:9543
YAML
circus server --config .tmp/config.yaml

# Open the setup link logged by the server and create owner@example.com.
# Terminal 2: issue an enrollment link for that user's email.
circus server enroll-token create --user owner@example.com --role both \
  --url http://127.0.0.1:9543 --config .tmp/config.yaml
# -> http://127.0.0.1:9543/join#<daemonToken>.<workerToken>

# Enroll this machine as both roles (paste the link, or pipe it in).
circus join --name desk
```

设置链接在每次服务器启动时打印一次；参见 [operations.zh.md](operations.zh.md#首次启动与超级用户)。已登录用户也可以从 Web UI 签发注册链接（`/devices` 上的 **Add device**）。

### 机器名称

没有 `--name` 时，机器以其短主机名加入。名称是 1–63 个字符，取自 `A–Z a–z 0–9 . _ -`，以字母或数字开头，并且在活跃设备之间、以及在活跃 worker 之间分别按用户唯一，忽略 ASCII 大小写：`Desk` 和 `desk` 是同一个名称，它保留加入时的大小写，而任何指定设备（`circus call --device`、`revoke`、Web UI）的命令或工具调用都以任意大小写找到它。

### 重新加入

再次加入一台机器（重装、凭据丢失、另一个 `CIRCUS_HOME`）会替换其该角色的先前身份：使用任何链接的 `circus join` 会吊销你同一角色和机器 ID 的设备或 worker（参见[机器身份](#机器身份)），与删除它的效果完全相同（参见 [devices.zh.md](devices.zh.md#删除与吊销)），且没有 `--name` 时新身份会继承其名称；`circus join` 会打印 `Replaced this machine's earlier daemon "desk" (<id>).`。同一控制面的凭据文件无需 `--force` 即可替换；另一个控制面（或监听模式）的凭据文件仍需要 `--force`。当先前身份在线时，加入会被拒绝：

- 如果它来自本机的同一次启动且仍在运行：请先停止它（`circus daemon stop`、`circus worker stop` 或前台进程）；
- 如果它来自另一台具有相同机器 ID 的机器，则机器 ID 重复（克隆的 VM 或镜像）：在其中一台上重新生成它，或设置 `CIRCUS_MACHINE_ID`（参见[克隆的机器](#克隆的机器)）。

在另一台机器持有的名称下加入会被拒绝：请选择另一个 `--name`。要接管另一台机器或另一个 OS 用户的设备或 worker，请改为重新加入它：

- 在 Web UI 中，离线设备或 worker 的行菜单中的 **Rejoin…** 会为该单个角色打开添加对话框，其名称固定。
- 管理员可以用 `circus server enroll-token create --user <email> --role daemon --replace <name>`（或 `--role worker`；不能是 `both`）签发相同的链接。

使用重新加入链接加入会在一个事务中替换该设备或 worker，无论它在哪里运行，且新身份会继承其名称。当被链接的那个在线时、当它在链接签发后被删除时、当加入时传入了另一个 `--name` 时，以及当本机已有另一个同角色的设备或 worker 时，加入会被拒绝：请先在 Web UI 中删除那个，或用普通链接加入，后者会替换它。

### 机器身份

一台*机器*是一个 OS 安装上的一个 OS 用户：其机器 ID 是 OS 机器 ID（`/etc/machine-id`、macOS 的平台 UUID）、数字用户 ID、容器运行时的容器主机名（`/.dockerenv` 或 `/run/.containerenv`），以及设置时的 `CIRCUS_INSTANCE` 的哈希。一台机器的 daemon 和 worker 报告相同的 ID，这使得 worker 对该设备是*本地的*：它可以在其上运行本地模式会话。一台计算机上的两个 OS 用户，以及每个容器，都是独立的机器。

### 每个 OS 用户一个 daemon 和一个 worker

每个 OS 用户每个控制面最多运行一个 daemon 和一个 worker。两者都会在 OS 用户 home（按 passwd 数据库所记录）下的锁（`~/.local/state/circus/locks`）中持有锁，无论 `HOME`、`CIRCUS_HOME` 或 `XDG_*` 如何设置；第二个会拒绝启动并指出正在运行的那个的进程。用于另一个控制面的 daemon 或 worker 会在其旁边运行。`CIRCUS_INSTANCE`（字母、数字、`-` 和 `_`，最多 32 字节）是一个开发设置：每个值都是一台独立的机器，拥有自己的锁（参见 [development.zh.md](development.zh.md)）。

### 克隆的机器

从另一台克隆的 VM 或镜像会保留其 `/etc/machine-id`，因此两者报告同一个机器 ID。当两者都在线时，控制面会将这台机器标记为重复：其上没有 worker 会被视为某设备的本地 worker，Web UI 会在其卡片上说明这一点。当原机器的身份在线时，加入克隆机会被拒绝。给每个克隆机自己的机器 ID：

```sh
sudo rm /etc/machine-id && sudo systemd-machine-id-setup
```

并在那里重启 circus。在无法更改机器 ID 的地方，为 daemon 和 worker、以及 `circus join` 设置一个自己的 `CIRCUS_MACHINE_ID` 值（最多 256 字节）；它会替换哈希中的 OS 机器 ID。模板应在被克隆前清除 `/etc/machine-id`。

已安装的服务会保留安装它的 shell 的 `CIRCUS_MACHINE_ID` 和 `CIRCUS_INSTANCE`。当 `circus join` 以其他值运行时，它会保存凭据但不重启服务，因为那会报告旧的机器 ID：它会告诉你从该 shell 重新安装服务（`circus daemon install`、`circus worker install`）。

在双角色链接上，每个角色各自注册。当 daemon 加入而 worker 未加入时，`circus join` 会说明如何单独注册 worker：使用同一链接的 `circus join --role worker`（除非链接本身被拒绝，其 worker token 仍未被使用），或使用新的 worker 链接。

### 在设备上运行工具

```sh
# Start the device daemon in the foreground. It reconnects after network
# and server failures. It exits if the server refuses its credential
# (HTTP 401/403) or rejects its handshake (such as an unsupported version).
# When the server proves it revoked the credential (the device was deleted
# or replaced), it also removes the credential file (see devices.md).
circus daemon

# Terminal 3: run a tool on the device. Tool text goes to stdout; JSON
# status lines go to stderr.
circus call --device desk --cwd /tmp --wait bash 'echo hello from circus'
circus call --device desk read /etc/hostname
echo "new content" | circus call --device desk write /path/to/other.txt
circus call --device desk edit /path/to/note.txt --old circus --new circus-user
```

`circus call` 使用来自 `circus join` 的 worker 凭据：它需要一个能拨通控制面的 worker 凭据。

查询和取消驱动退出码。取消打印服务器的单一回复，即取消被记录后读取的调用状态：对仍在运行的调用的查询以 4 退出，对正在运行的调用的取消以 0 退出并显示 `dispatched`，并中断工具（退出码 143，`Command was interrupted`）：

```sh
circus call --device desk --cwd /tmp --wait bash 'until [ -f /tmp/done ]; do sleep 2; done' &
sleep 1
circus call query <call-id>   # exit 4 while Accepted/Dispatched
circus call cancel <call-id>  # exit 0
```

调用 ID 来自每次提交 stderr 上的第一行 JSON。退出码：

- 0：工具结果（包括 `is_error` 结果），或被答复为 Cancelled 或 Dispatched（意图已记录）的取消；
- 1：被拒绝（包括未知设备名或已吊销的凭据）、丢失、离线、已取消（当 `query` 发现已取消的调用时也是如此）、未知调用 ID、用法错误或其他本地错误；
- 3：结果未知：对提交、`query` 或 `cancel` 的 Unknown 答复，或提交发送后的传输失败或中断（重新连接后查询该调用 ID）；
- 4：`query` 发现调用仍为 Accepted 或 Dispatched。

对已经完成的调用的取消会以该结果答复并按上述方式退出：结果（完整的工具输出打印到 stdout，从 daemon 获取）或先前的取消为 0，丢失、离线或被拒绝为 1。

### 检查凭据

`circus doctor` 对照服务器检查每个角色存储的凭据，每次检查一行（`--role` 只检查一个角色）：

```sh
circus doctor
# [daemon] control plane http://127.0.0.1:9543, principal <id>
# [daemon] ok   reachable (healthz 200)
# [daemon] ok   ready
# [daemon] ok   credential accepted
# [worker] control plane http://127.0.0.1:9543, principal <id>
# [worker] ok   reachable (healthz 200)
# ...
```

### 没有服务器的 daemon

daemon 的本地 harness 也可以在没有服务器的情况下工作，从 stdin 每行读取一个 protojson `DeviceCall`：

```sh
circus daemon call <<'EOF'
{"callId":"read-1","sessionId":"demo","read":{"path":"/etc/hostname"}}
{"callId":"bash-1","sessionId":"demo","bash":{"command":"echo hello from circus","cwd":"/tmp"}}
EOF
```

## 运行 agent 会话

`circus call` 只演练设备路径。要从 Web UI 运行 Claude Code 会话，你还需要为同一个 Web 用户准备：

1. 在持有项目文件的机器上的一个 worker：用 `circus worker install` 安装的已发布 worker（[devices.zh.md](devices.zh.md#worker-服务)），或从源码运行的 worker（[worker/README.md](../worker/README.md)）；
2. 在该 worker 上安装 Claude Code，从 `/devices` 上 worker 所在行安装；
3. 一个模型提供方（API key 或 OAuth token），在 `/devices` 上添加并为该 worker 的 Claude Code 选择；
4. 一个在设备上有位置的项目：侧边栏中的 **New project**。

在项目的新对话页（侧边栏项目旁的方形笔图标）发送消息会创建一个会话并打开它。本地会话在 worker 的机器上运行其内置工具。远程会话通过其 daemon 链路到达设备。参见 [architecture.zh.md](architecture.zh.md#本机模式)。

## 监听模式

当控制面能够到达机器时使用监听模式。在机器上准备凭据，然后启动你想要配对角色。

```sh
circus join --listen --role both
circus daemon install
circus worker install
```

`circus join --listen` 默认使用 daemon 角色。daemon 监听端口 28286，worker 监听 28287。使用 `--daemon-listen` 和 `--worker-listen` 选择地址。仅端口会绑定到所有接口。使用 `circus daemon` 在前台运行 daemon 监听器。

在 Web UI 中为每个请求的角色输入打印的配对 token 和机器的 URL。双角色加入为两个角色使用一个配对 token。在 Web 对话框中设置名称。HTTP 以明文携带凭据。请使用可信网络，或在监听器前放置支持 WebSocket 的 HTTPS 反向代理。控制面在配对和拨号时遵循其 HTTP 代理环境变量。

要更改机器的绑定地址，运行 `circus daemon install --listen ADDR` 或 `circus worker install --listen ADDR`。对于待处理的凭据，install 会再次打印配对 token。更新 Web UI 中相应的 URL，使控制面断开并拨号新地址。

`circus doctor` 报告每个监听角色的绑定地址、配对状态以及其端口是否已绑定。`circus call` 和 `circus ledger` 需要一个能拨通控制面的 worker 凭据。要重新加入一个监听角色，使用 `circus join --listen --role ROLE --force`，并通过其离线身份上的 **Rejoin…** 进行配对。

worker 的附件操作在拨号和监听模式下都使用经过认证的 worker 链路。每个操作都指明会话和当前租约 epoch。控制面检查租约，并计入会话用户的配额和并发限制。文件传输在任一连接模式下通过会话设备的 daemon 链路进行（[wire 协议](wire/daemon-link.zh.md#daemon-链路上的附件传输)）。

关于监听模式下的 Web 开发，参见 [development.zh.md](development.zh.md#针对控制面的-web-ui)。
