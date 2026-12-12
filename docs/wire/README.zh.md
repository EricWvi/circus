# circus link 线协议

[English](README.md) | 中文

这是控制面与其两类链路客户端之间的线协议：设备 daemon（`/v1/link/daemon`）和
worker（`/v1/link/worker`）。编写它的目的是让对端无需阅读 Go 代码即可实现。传输行为由
Go 实现；数值型传输限制会给出对应的 Go 符号（包 `wire`，另有说明者除外）。会话
处理规则定义了控制面会话服务（`internal/controlplane/sessions`）所实现的契约。

协议版本：**1**（`ProtocolVersion`）。消息是 `proto/circus/v1/` 中的 proto3
消息（`link.proto`、`daemon_link.proto`、`worker_link.proto`、`device.proto`、
`session.proto`）；TypeScript 绑定生成到 `gen/ts`（`@circus/proto`）。运行
`npm run build --prefix gen/ts` 可在被忽略的 `gen/ts/dist` 中生成导出的 JavaScript
和声明文件；`npx tsc --noEmit -p gen/ts` 仍是类型检查关口。“MUST”标记 Go 对端会强制执行的内容（违反
会关闭链路）或 Go 对端所依赖的内容；“SHOULD”标记 Go 客户端的参考
行为。

记号：F = 协商得到的 `max_fragment_bytes`，M = 协商得到的
`max_message_bytes`。KiB/MiB 为 2 的幂。

## 文件

- [transport.md](transport.zh.md)：传输、握手、分帧、活性、解码限制与排序。
- [daemon-link.md](daemon-link.zh.md)：daemon 链路上的 Codex 隧道、设备查询、直接文件指令、Library 传输、机器更新与工作区准备。
- [ledger-snapshots.md](ledger-snapshots.zh.md)：会话 Ledger 快照。
- [worker-link.md](worker-link.zh.md)：worker 链路操作与请求 ID，以及 worker 链路上的 Library 和 agent。
- [sessions.md](sessions.zh.md)：会话处理契约、本机模式、提供方与启动环境。
- [leases.md](leases.zh.md)：fencing 与租约、提示、只读与删除、停止后台任务、会话操作、提示词缓存保活。
- [turns.md](turns.zh.md)：transcript 追加、输入与轮次、持久化标记、worker 事件载荷、损坏的 transcript、恢复、状态、拒绝与字段上限。
- [conformance.md](conformance.zh.md)：最小实现子集与一致性检查清单。

面向浏览器的 Connect API 见 [web-api.md](../web-api.zh.md)。
