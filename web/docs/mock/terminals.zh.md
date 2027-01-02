# 终端

[English](terminals.md) | 中文

属于 [Web UI 的 API mock](../mock.zh.md)。

mock 在和服务器相同的客户端接口后面提供 `TerminalService` 和终端通道（每个页面一条、传送终端列表和终端字节的 WebSocket），实现在 `src/api/mock/terminals.ts`；每个终端里运行一个小小的假 shell（`src/api/mock/terminal-shell.ts`）。Web 界面怎样使用它们，见[终端](../design/terminal.zh.md)。

## 它像服务器一样做的事

- 每个终端的输出是一个从 0 开始编号的字节流，保留最后 1 MiB。订阅在续接偏移（页面要求从哪里继续）仍被保留时从那里开始，否则从保留的最早字节开始并带上 `reset`；落后超过 1 MiB 的读者也这样从头开始。
- 每个订阅最多发送到上次确认的偏移之后 256 KiB；shell 从不因为读得慢的读者而暂停。
- 一条通道同时最多订阅 16 个终端；第十七个订阅会关闭这条通道。
- 一个会话最多 8 个终端。重复的 `clientRequestId` 在第一个请求创建的终端还存在时返回那个终端，不管它写的是哪个 `directory`。
- `directory` 像预览的路径那样在会话的设备上解析（见[文件](files.zh.md)）：shell 从那里启动，所以它的提示符和 `pwd` 都显示这个目录（`eric@devbox:~/src/circus/src/lib$`）。格式不对的会被拒绝（`FILES_INVALID_PATH`）；不是 shell 能进入的目录时启动失败，说明用 shell 自己的话（`TERMINAL_START_FAILED`，`cd: not a directory: README.md`）。为空时是会话的目录。
- CreateTerminal 拒绝 agent 的会话、已归档的会话、工作目录还没准备好的会话、已有 8 个终端的会话，以及设备离线的会话，并给出和服务器相同的原因。CloseTerminal 拒绝关闭有程序在前台运行的终端，除非设置了 `force`。
- 设备在 mock 里离线的终端无法连接：输入被丢弃，也不发出输出；它继续运行。mock 每秒查看两次设备和会话：会话被归档或删除的终端以相应的原因结束。
- 终端和会话一样只存在于这个标签页的内存里：重新加载后就没有了（下面的 preset 会预置一些）。预置的终端在用同样的 preset 加载时 id 每次都相同（`term_demo1`、`term_demo2`……），所以带着 preset 重新加载的页面会找回它保存的标签页，不带的则会看到它们已经消失。

## 假 shell

一个提示符（`eric@devbox:~/src/circus$`）、带回显的行编辑（方向键、Home 和 End、Backspace 和 Delete、Ctrl+A、Ctrl+E、Ctrl+U、Ctrl+K、Ctrl+L，以及用上下键翻历史）、bracketed paste（粘贴的换行会执行这一行），以及这些命令：

| 命令 | 作用 |
| --- | --- |
| `help` | 列出命令，并附一个可以试 Ctrl+点击的链接 |
| `echo TEXT` | 打印 TEXT |
| `ls` | 列出一个文件夹，带颜色 |
| `seq N` | 打印 1 到 N（`seq A B`：A 到 B），用来滚动和填满回滚 |
| `flood` | 尽可能快地打印彩色的行，直到按 Ctrl+C |
| `title TEXT` | 设置终端的标题（OSC 0） |
| `sleep N` | 运行 N 秒：一个前台程序，所以关闭终端前会先询问；Ctrl+C 结束它 |
| `clear`、`pwd` | 和 shell 里一样 |
| `exit [CODE]` | 结束 shell；它的标签页随之消失 |

## preset 和开关

| preset | 添加的内容 |
| --- | --- |
| `terminal` | circus 的 `web-vite` 里一个有输出的终端（`ls`、一条编译器警告，提到 `src/lib/deep/…/innermost_module_with_a_long_name.rs:4:13`，长到在窄面板里会折行，以及 `seq 40`），以及 toolbox 的 `dotfiles-go` 里一个终端，后者的设备（eric-win）离线 |
| `terminals` | `web-vite` 里三个终端，其中一个标题很长 |
| `terminalsfull` | `web-vite` 里八个终端：一个会话最多能有的数量 |
| `terminalbusy` | `web-vite` 里一个正在运行 `sleep` 的终端：关闭它会先询问 |
| `terminalfail` | CreateTerminal 像设备无法启动 shell 那样失败（`TERMINAL_START_FAILED`，“fork/exec /bin/zsh: no such file or directory”） |
| `terminalhang` | CreateTerminal 永不回答：标签页一直是“正在启动” |
| `draft` | circus 在 devbox 的草稿会话，带一个终端：新会话页会找到它（见[草稿会话](sessions.zh.md#草稿会话)） |
| `draftbusy` | 同一个草稿会话，它的终端正在运行 `sleep`：切换位置时会指出它 |
| `draftfull` | 同一个草稿会话，带八个终端：“终端”卡片不可用 |
| `draftoffline` | toolbox 在 eric-win（离线）的草稿会话，带一个终端：切换位置时说明无法确认 |

状态面板的 API 失败开关也作用于终端的调用（`mockFail=terminals.createTerminal:unavailable`、`mockFail=terminals.closeTerminal:internal`），它的会话事件流开关也会像断开会话事件流那样断开终端通道（`mockStream=flaky`：打开四秒后断开，接着三次重连失败；`mockStream=down`：再不恢复），用来查看无法连接的终端在重连时显示的那一行。

脚本可以从 `window.__circus_mock_terminals__` 读取 mock 的通道订阅了哪些终端，以及每个终端的大小（`subscriptions()`：每个打开的通道一个终端 id 列表；`terminals()`）。页面只订阅它正在观看的终端，所以每个列表里只有那一个，或者为空。
