# Web UI 的 API mock

[English](mock.md) | 中文

默认情况下（`VITE_CIRCUS_BACKEND=mock`，参见 [README.md](../README.md#backends)），Web UI 连接的是一个运行在浏览器内的控制面 mock（`src/api/mock/`，演示数据在 `src/mock/`）。服务器会拒绝的请求它也拒绝，发出的原始会话事件也和服务器相同，所以页面跑的代码和连接服务器时一样。mock 是开发工具：服务器构建（`VITE_CIRCUS_BACKEND=server`）里完全没有它（参见[不进入生产构建](mock/states-panel.zh.md#不进入生产构建)）。

通过状态面板可以到达 mock 能展示的每个屏幕和状态；本页其余部分是参考资料，涵盖 mock 的演示数据、URL 参数，以及消息、名称和 URL 中能触发特定行为的魔法词。

## 目录

- [状态面板](mock/states-panel.zh.md)
- [演示账号与存储、URL 参数、文件夹选择器、监听模式](mock/setup.zh.md)
- [worker 与 agent](mock/devices.zh.md)
- [会话、项目演示、通知](mock/sessions.zh.md)
- [agent、Codex 主会话、主会话](mock/agent-sessions.zh.md)
- [issue、远程模式、Ledger、记忆、资料空间、会话附件](mock/project-features.zh.md)
- [终端：假 shell、preset 和开关](mock/terminals.zh.md)
- [文件：会话的工作目录，以及让它离线](mock/files.zh.md)
- [Git：会话的仓库、它的变更和预设](mock/git.zh.md)
