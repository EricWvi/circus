# Library

[English](library.md) | 中文

Library 保存用户上传的文件和文件夹快照。它属于用户而不属于项目，所以用户的每个会话都能引用。条目都在顶层，各有一个 id；文件夹是不可变的快照，文件夹里的文件用文件夹 id 加相对路径定位。名字不要求唯一，写入总是新建条目：Library 里的东西不会被覆盖。Web UI 在 Library 页列出条目，对话里用 `circus://library/<item_id>[/<path>]` 链接引用，点击在右侧内容区打开。

本页讲会话怎么使用 Library、模型被告知什么。其余部分见：

- 组件和代码：[architecture.zh.md，"Library"](../architecture.zh.md#library)；
- 存储、配额和清理：[operations.zh.md，"Library 存储"](../operations.zh.md#library-存储)；
- 浏览器接口：[web-api.zh.md，"Library"](../web-api.zh.md#library)；
- 上传审批与预览：[security.zh.md，"Library 上传"](../security.zh.md#library-上传)和["Library 预览"](../security.zh.md#library-预览)；
- 协议：[wire/worker-link.zh.md，"worker 链路上的 Library"](../wire/worker-link.zh.md#worker-链路上的-library)和[wire/daemon-link.zh.md，"daemon 链路上的 Library 传输"](../wire/daemon-link.zh.md#daemon-链路上的-library-传输)；
- worker 一侧的细节：[worker/DESIGN.md，"Library"](../../worker/DESIGN.md#library)（英文）。

## 在会话里

worker 通过进程内的 `circus` MCP 服务器提供三个工具（`worker/src/library/`）。文件内容经 daemon 链路在 Library 和会话设备之间传输，所以本机模式和远程模式下工具的行为相同。下载的位置和上传时相对路径的起点都是会话的起始目录（agent 是它的 worktree），不随主线程 `cd` 变化，所以一个会话只有一个 `.circus/`。

- **`library_list`** 列出用户的顶层条目，或某个文件夹里一个目录的条目，每页约 20 KiB。
- **`library_read`** 把条目（或文件夹里的一个文件、一个目录）的副本下载到设备上会话起始目录下的 `.circus/library/`。daemon 校验大小和 SHA-256 后以只读方式（权限 0400）放好；元数据仍然一致的缓存副本直接复用。文本（带行号，支持 `offset`、`limit`）和 5 MiB 以内的图片同时直接放进工具结果；其他类型只给路径，由模型用自己的工具处理副本。
- **`library_upload`** 把本地文件或文件夹（只接受普通文件和目录）新建为一个条目。不论权限档，每次都要用户批准：daemon 先扫描路径，用户在审批卡片上看到绝对路径、类型、文件数、字节数和名字；批准绑定扫描得出的指纹，批准后内容变了上传就失败。没有"总是允许"。agent 没有这个工具。

daemon 在第一轮之前准备会话起始目录下的 `.circus/`：它在 Git 里忽略自己，`.circus/local/` 用来放由 Library 内容派生、又不属于项目的文件。agent 的 `.circus/local/` 在它的 worktree 里，随 worktree 一起删除。

## 提示词

本节逐字列出 circus 就 Library 对模型说的全部内容。系统段在 `worker/src/prompts/library.ts`（快照在 `worker/test/prompts/__snapshots__/`）；工具描述和结果在 `worker/src/library/`。

### 各种会话分别拿到什么

| 会话 | 系统段 | 工具 | 上传 |
| --- | --- | --- | --- |
| Claude Code 主会话 | 主会话版，追加到系统提示末尾 | list、read 预先放行；upload | 专门的 PreToolUse hook 和 `canUseTool`：拒绝这次调用，审批卡片发给用户 |
| Claude Code agent | agent 版，追加到系统提示末尾 | list、read；upload 在 `disallowedTools` 里 | — |
| Codex 主会话 | 主会话版，作为 `turn/start.additionalContext` 的一条（developer 消息） | list、read、upload，在 `mcp__circus` 命名空间里 | MCP 处理函数让调用失败，审批卡片发给用户 |
| Codex agent | agent 版，作为 `additionalContext` 的一条 | list、read；不挂载 upload | — |

每个会话都有这一段；文字不随会话状态变化，不会改变提示词前缀。Claude Code 的 CLI 子代理拿不到 Library 段（见[功能](README.zh.md)），但能调用主线程的 Library 工具；从子代理上传同样要过审批卡片。

### 系统段：主会话版

```
# Library
The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.
Use `mcp__circus__library_list` to browse, `mcp__circus__library_read` to download a copy and view text or images, and `mcp__circus__library_upload` to share a local file or folder as a new Library item.
- Library copies under `.circus/library/` are read-only. Do not modify them.
- Writing to the Library always creates a new item. Never overwrite an existing file or folder.
- Write files you derive from Library items that do not belong in the project, such as converted files or reports, under `.circus/local/`.
- Each upload shows the user an approval card with the path, file count, size and name. The call is declined until the user approves it, and then you will be told to retry it.
```

### 系统段：agent 版

```
# Library
The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.
Use `mcp__circus__library_list` to browse and `mcp__circus__library_read` to download a copy and view text or images. If you need to upload to the Library, tell your main session.
- Library copies under `.circus/library/` are read-only. Do not modify them.
- Write files you derive from Library items that do not belong in the project, such as converted files or reports, under `.circus/local/`.
- Files under `.circus/local/` are not committed and are deleted with your worktree. Name them in your report so your main session can keep them.
```

### 工具描述

| 工具 | 描述 | 参数 |
| --- | --- | --- |
| `library_list` | List this user's top-level Library items or the entries of one folder directory. | `item_id`：Folder item ID. Omit to list top-level items. `path`：Directory path inside the folder. `page_token`：Next page token from an earlier list result. |
| `library_read` | Download an immutable Library item or file to `.circus/library/` in the session's start directory (your worktree for an agent), with inline text or image content when possible. | `item_id`：Library item ID. `path`：File path inside the folder. Omit to download the whole item. `offset`：First line of inline text, counting from 1. `limit`：Maximum lines of inline text. |
| `library_upload` | With the user's approval, upload a local file or folder as a new Library item. | `path`：Local file or folder path, absolute or relative to the session's start directory. `name`：Name for the new Library item. Defaults to the local basename. |

### 工具结果

`library_read` 的结果以这段开头：

```
Library copy is available at "/project/.circus/library/lib_example.txt" (12 bytes). It is a read-only copy of [text.txt](circus://library/lib_example) (Library item lib_example). Do not modify it. You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".
```

能直接给内容时，后面接文本或图片。上传成功返回 `Created a new Library item [name](circus://library/<item_id>).`

### 上传审批

上传的第一次调用在卡片等待用户时被拒。Claude Code 的拒绝原因：

```
Upload denied pending user approval. This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

Codex 的工具错误：

```
Upload was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

用户批准后，控制面发一条普通 user 消息（`internal/prompts/approvals.go`），重试的调用使用这次的一次性授权：

```
The user approved this mcp__circus__library_upload call on device "laptop" once: {"path":"/project/report.pdf","kind":"file","files":1,"bytes":2048,"name":"report.pdf"}
Retry it now.
```

示例来自远程会话。本机会话会省去 `on device "laptop"`。
