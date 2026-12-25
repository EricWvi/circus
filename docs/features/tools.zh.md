# circus MCP 工具

[English](tools.md) | 中文

worker 通过 circus MCP 服务提供附件、协作、agent 和议题工具。Claude Code 先列出工具名，再用 `ToolSearch` 加载定义。Codex 在 `mcp__circus` 命名空间中按需加载。完整参数表由工具定义[自动生成](tools.md#tool-reference)。

## 前台 Bash 命令的实时输出

Claude Code 运行前台 Bash 命令时，工具卡片会合并显示标准输出和标准错误，最多保留末尾 8 KiB。本地会话中，命令运行约 3 秒后，worker 开始从 CLI 读取输出。更短的命令只显示最终结果。worker 只发送变化的输出，因此中途打开本地会话时，预览可能要等命令再次写入才会显示。打开远程会话时，设备守护进程会发送当前输出的末尾部分，之后在有人查看期间发送变化的输出。

卡片每秒最多更新两次。实时预览仅供显示，不会保存，也不会发送给模型。命令结束时，工具结果会取代预览。

## 可用范围

- 主会话可以用 `attachment_list`、`attachment_read` 和 `attachment_upload` 管理附件，用 `session_read`、`session_send` 和 `team` 与其他会话协作。附件下载和相对上传路径以会话起始目录为准。
- 开启编排的主会话还可以用 `usage` 查询模型和配额，用 `agent_create`、`agent_send`、`agent_stop`、`agent_shutdown` 和 `agent_list` 管理 agent。agent 在回合结束时向主会话汇报。
- 关闭账本和议题后，所有议题工具和 `agent_create` 的 `issue` 参数都会移除。各类会话可用的工具见[权限表](tools.md#availability)。

## 创建 agent

先调用 [`usage`](tools.md#usage) 查看可用模型、各模型支持的速度与推理强度和配额窗口，再用 [`agent_create`](tools.md#agent_create) 指定首个任务。每个主会话最多同时有八个忙碌的 agent。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 项目内唯一的名称，最多 48 个字符，使用小写字母、数字和单个连字符分隔的单词。 |
| `prompt` | 是 | 首条消息，说明任务和需要汇报的内容。 |
| `model` | 是 | `usage` 返回的模型 ID，决定 agent 类型。 |
| `speed` | 否 | 从 `usage` 列出的 `fast` 和 `ultrafast` 中选择，省略时使用 `standard`。实际档位见 `agent_list` 和通知中的 `<speed>`。 |
| `effort` | 否 | 只能选择 `usage` 为该模型列出的推理强度。省略或留空时，优先采用模型支持的默认档，其次是支持的 `medium`，否则取第一档。列表为空时，内部使用 `medium` 作为默认值。 |
| `cwd` | 是 | 已存在的目录，可用绝对路径或相对于会话起始目录的路径。 |
| `issue` | 否 | 议题编号，如 `12` 或 `#12`。系统会登记参与者并在首条消息中注明议题。 |

## 议题

[`issue_create`](tools.md#issue_create) 和 [`issue_comment`](tools.md#issue_comment) 要求 `body` 和 `body_file` 二选一，[`issue_update`](tools.md#issue_update) 最多接受其中一个。文件路径以当前工作目录为准。Claude Code 跟踪本地 CLI 或远端设备的目录，Codex 使用线程的固定工作目录。
