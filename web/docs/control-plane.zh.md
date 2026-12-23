# 让 Web UI 连接控制面运行

[English](control-plane.md) | 中文

本页说明如何以服务器模式运行 Web UI，连接本地控制面，并搭配脚本化 worker 和设备 daemon。返回 [README.md](../README.md)。

在仓库根目录下，分别在两个终端里运行控制面和 Web UI。

```sh
# Terminal 1: the control plane, with web/dev.server.yaml
# (127.0.0.1:8443, plaintext, database in .tmp/dev/circus.db).
task web:dev:server

# Terminal 2: the Web UI in server mode.
task web:dev BACKEND=server
```

如果数据库里还没有超级用户，服务器会在日志里输出一条设置链接（一行 JSON 中的 `url` 字段）：

```
{"level":"INFO","msg":"*** Initial setup required: open the link to create the super user. ...","url":"http://localhost:5173/setup?token=...", ...}
```

因为开发配置里的 `public_url` 是 `http://localhost:5173`，这条链接已经指向 Vite 的 origin。在浏览器中打开它，创建超级用户。token 只在服务器的这次运行期间有效，重启服务器可以拿到新的 token。然后在第三个终端里，为你打算用来创建会话的 Web 账号注册脚本化 worker。

```sh
task web:dev:worker USER_EMAIL=dev@example.com
```

把 `dev@example.com` 换成设置时使用的邮箱。worker 会复用 `.tmp/dev/config/worker.json` 中已有的注册。要改为给另一个 Web 账号注册，先停掉 worker、删除这个文件，再用新邮箱重新运行任务。如果服务器也想从头开始，停掉各个开发进程，删除数据库 `.tmp/dev/circus.db` 以及 `.tmp/dev/config`、`.tmp/dev/state` 和 `.tmp/dev/cache` 下的开发 CLI 文件。

会话需要一个位于已注册设备上的项目位置。`task cli -- <args>` 以 `CIRCUS_HOME=.tmp/dev` 从源码运行 CLI，因此它的凭据、daemon 状态和命令输出都留在 `.tmp/dev` 下，不会碰到已安装的 circus（参见 [docs/development.zh.md](../../docs/development.zh.md#开发-cli)）。为同一个 Web 用户注册一台本地设备，并在另一个终端里运行它的 daemon：

```sh
go run ./cmd/circus server enroll-token create --config web/dev.server.yaml \
  --user dev@example.com --role daemon --url http://127.0.0.1:8443 |
  task cli -- join --role daemon --name web-dev-device
task cli -- daemon
```

也可以用该用户登录，在 `/devices` 上点 **添加设备**。开发服务器是开发构建，所以对话框只给出 join 和 daemon 两行命令，并且已经写成 `task cli --` 的形式；在仓库根目录运行即可。在对话框里填的名称会传给 `join --name`。对话框中的链接指向 `public_url`，即 Vite 的 origin，因此机器经由 Vite 代理访问服务器。

`task web:dev:daemon USER_EMAIL=dev@example.com` 一步完成上述操作（首次运行时在 `.tmp/dev` 下注册 `web-dev-daemon`）；给它和 `task web:dev:worker` 加上 `LISTEN=1` 可以试用监听模式（参见 [docs/development.zh.md](../../docs/development.zh.md#针对控制面的-web-ui)）。要运行真正的 Node worker 而非脚本化 worker，参见 [worker/README.md](../../worker/README.md#run-from-source)。

创建一个项目，位置选在 `web-dev-device` 上，填入该设备上一个已有的绝对目录。在项目的新会话页面发一条消息：这会创建一个会话并打开它。worker 会流式返回一段引用你输入的 Markdown 回复。下面这些输入会触发特定的会话行为。

| 输入 | 行为 |
| --- | --- |
| `/fake bash <command>` | 在会话的工作目录中运行 Bash。 |
| `/fake read <path>` | 读取设备上的文件。相对路径基于会话的工作目录。 |
| `/fake approve <command>` | 拒绝 Bash 后请求审批。批准后，在当前轮次中重试 Bash；会话空闲时则启动新的一轮。 |
| `/fake ask` | 提出两个问题（其中一个是多选）并结束本轮。回答后开始下一轮，回复中会引用这些答案。 |
| `/fake slow <seconds>` | 拉长回复时间，用来试验中断和 NOW 输入。 |
| `/fake think` | 在回复前发出一个思考块。 |
| `/fake crash` | 在轮次进行中丢掉所有本地会话，两秒后以新的 boot 启动。服务器会记下被中断的轮次。 |
| `/fake blip` | 断开两秒，然后恢复同一个租约并完成本轮。 |
| `/fake break` | 报告 transcript 镜像失败。用 RecoverSession 接受这个缺口。 |
| `/fake job <command>` | 在设备上启动一个 Bash job，并送达它的完成通知。 |
| `/fake large <bytes>` | 不实际运行，直接用这么多字节的输出答复一次 Bash 调用（超过 256 KiB 时，视图保存的是截断后的结果）。 |
| `/fake parallel <command>` | 运行两次 Bash，作为同一个模型响应里的两次工具调用。 |
| `/fake error` | 以错误结束本轮。 |
| `/fake context <percent>` | 把上下文用量设为 0 到 100 之间的整数百分比。用 `80` 和 `95` 试验警告阈值。 |
| `/fake compact` | 显示一次手动压缩及其摘要和命令输出，然后是空结果和降低后的上下文用量。 |
| `/fake compact auto` | 在回复过程中压缩，然后带着缩小后的上下文继续回答。 |
| `/fake retry [n]` | 发出 1–10 次过载重试，间隔约一秒，然后正常回复。默认 3 次。 |
| `/fake ratelimit` | 以触及五小时限额为由拒绝请求，并以错误结束本轮。 |
| `/fake ratelimit warning` | 显示七天用量达到 90% 的警告，然后继续回复。 |
| `/fake refusal` | 显示部分响应、一条提示信息和一条合成的用户备注，然后继续用同一个模型。 |
| `/fake refusal fallback` | 撤回被标记的部分响应，换用另一个模型继续，会话之后都用这个模型。 |
| `/fake refusal none` | 显示一次没有回退模型的拒绝，并以错误结束本轮。 |

Bash 和 Read 用的是真实的 daemon 及其文件系统。用完后，在各自的终端里按 Ctrl-C 停止 worker、daemon、Vite 和服务器。控制面不可达时，worker 会尝试刷出事件并释放会话租约，最多可能要五秒才退出。

各部分如何配合：

- Vite 把 `/circus.v1.*`（Connect RPC）、`/auth/*`（OIDC 重定向）和 `/v1/*`（机器链路，包括 WebSocket）代理到 `VITE_CIRCUS_SERVER`（默认 `http://127.0.0.1:8443`）。代理保留浏览器的 `Host` 和 `Origin`，因此服务器的 Origin 检查比对的是 `public_url`，即 Vite 的 origin。
- 会话 cookie 没有 `Domain`，服务器也重定向到相对路径，所以两者都停留在 Vite 的 origin 上。
- 用 `http://localhost:5173` 打开 UI，不要用 `127.0.0.1:5173`：换成别的 origin 会通不过服务器的 Origin 检查。
- OIDC 需要一个会重定向到 `http://localhost:5173/auth/oidc/callback` 的提供方；参见 `web/dev.server.yaml` 中注释掉的 `oidc` 块。

要让 Vite 指向另一个控制面，设置 `VITE_CIRCUS_SERVER`，并确保那个服务器的 `public_url` 是 Vite 的 origin。
