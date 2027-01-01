# 资料空间与会话附件

[English](library-attachment.md) | 中文

circus 把用户的文件放在两个地方。**资料空间**（Library）归用户所有，存放在资料空间页面上传的文件和文件夹快照，所有项目都能使用。**附件**归某个主会话所有，包括用户在消息里添加的文件、从设备保存的文件和模型发布的文件。两处的内容都不会被覆盖，彼此之间只通过复制关联：在消息里选用资料空间的条目，会把它复制进会话；把附件的某个版本存进资料空间，会新建一个记录来源会话的资料空间条目。模型只能看到本会话的附件，没有资料空间工具；agent 两者都没有。

本页说明附件是什么、怎样交给模型，以及模型看到的说明。其余内容见：

- 组件和代码：[architecture.zh.md，"资料空间与附件"](../architecture.zh.md#资料空间与附件)；
- 存储、配额和清理：[operations.zh.md，"Library 存储"](../operations.zh.md#library-存储)；
- 浏览器 API：[web-api.zh.md，"会话附件"](../web-api.zh.md#会话附件)和["Library"](../web-api.zh.md#library)；
- 上传检查和预览：[security.zh.md，"会话附件"](../security.zh.md#会话附件)和["资料空间与附件预览"](../security.zh.md#资料空间与附件预览)；
- 协议：[wire/sessions.zh.md，"消息附件"](../wire/sessions.zh.md#消息附件)、[wire/turns.zh.md，"附件投递"](../wire/turns.zh.md#附件投递)、[wire/worker-link.zh.md，"worker 链路上的附件"](../wire/worker-link.zh.md#worker-链路上的附件)和 [wire/daemon-link.zh.md，"daemon 链路上的附件传输"](../wire/daemon-link.zh.md#daemon-链路上的附件传输)；
- worker 一侧的细节：[worker/DESIGN.md，"Session attachments"](../../worker/DESIGN.md#session-attachments)。

## 附件

一条消息最多带 10 个附件，可以从电脑选文件，也可以从资料空间选条目；文件夹只能从资料空间选。一个会话最多有 1000 个附件。每个附件是一个文件或一份不可变的文件夹快照，带有来源（`user` 或 `model`）和编号的版本：

- 用户附件只有版本 1。每次保存[会话文件](files.zh.md)都会新建用户附件，即使已有同名附件。
- 模型附件从版本 1 开始。模型把附件 ID 传给 `attachment_upload` 即可发布新版本，新版本沿用原来的名称和类型。每个附件最多 100 个版本。

单个文件最大 2 GiB。文件夹最多 10000 个文件，其中的路径最长 1024 字节，每个名称最长 255 字节。会话的附件标签页（在对话旁边的标签页面板里）列出全部附件及其版本，用户可以打开或下载任一版本，也可以把它存进资料空间，并可另起名称。

回复中用 `circus://attachment/<id>` 链接引用附件，点击后在标签页面板的一个标签页里打开。后接斜杠和按段 URL 编码的路径可指向文件夹内的文件，加 `?v=<n>` 可指定版本，不指定时打开最新版本。

草稿是发送第一条消息前承载标签页的主会话。上传文件时指定草稿的会话 ID，文件就立即归该草稿所有。移动草稿或把它转为普通会话时，附件都会保留。Library 的会话列表不显示草稿。删除草稿也会删除它的附件。提交上传或将会话文件保存为附件时，服务器会更新草稿的最后活动时间。设备在线且已报告终端后，每日任务才会删除超过七天没有活动且没有存活终端的草稿及其附件。

上传时没有指定会话 ID 的文件处于**待绑定**状态。它们立即计入用户配额，如果会话的第一条消息没有绑定它们，24 小时后过期。每名用户最多有 100 个待绑定附件，其中的文件夹条目合计最多 100000 条，空文件也计数。

## 存储与清理

相同的内容只存一份对象，但每份副本、每个版本都按完整的原始大小计入用户的存储配额（默认 20 GiB）。会话占用是记录与附件之和。256 MiB 的记录上限只计算记录本身，不过随消息内联发送的图片保存在记录里，也会计入（见下文）。

默认在会话 30 天没有活动后，冷存储会清理会话记录。随后每日任务会清理该会话中最新版本同样超过 30 天的附件。任务每天都会重新检查已清理的会话，所以当时还太新的附件会在之后的某次运行中清理。清理会删除所有版本的内容，并在同一事务中释放其用量；名称、各版本的大小和时间保留，附件标记为已清理。大文件夹分批释放其中的文件，任务中断后从停下的地方继续。

删除会话会删除它的附件。从附件存进资料空间的条目会保留，并继续记录来源会话的 ID。

## 在会话中

worker 通过进程内的 `circus` MCP 服务器（`worker/src/library/`）为主会话提供三个工具，agent 一个也没有。内容经 daemon 链路在控制面和会话设备之间传输，所以本机模式和远程模式下用法相同。路径从会话的起始目录算起，副本存放在该目录的 `.circus/` 下。

- **`attachment_list`** 列出会话的附件及其来源、版本和清理状态，或者列出文件夹中某个目录的条目，每页约 20 KiB。
- **`attachment_read`** 把某个版本（默认最新版本），或文件夹中的一个文件或目录，下载到 `.circus/attachments/<id>/v<version>/<name>`。daemon 校验大小和 SHA-256，并以只读方式（权限 0400）放置副本；仍然匹配的缓存副本会直接复用。前 256 KiB 中的文本带行号内联返回（可用 `offset` 和 `limit` 分页），每次调用最多约 24 KiB。图片的 base64 不超过 5 MB 时内联返回。其他类型只返回路径，模型用自己的工具处理副本。
- **`attachment_upload`** 把本地文件或文件夹发布为新附件，或者发布为某个模型附件的新版本。它在任何权限模式下都不需要审批。路径解析后必须位于会话的起始目录内，daemon 在扫描路径、重新打开每个文件和提交之前都会检查。目录外的文件需要模型先复制进来，执行复制的 Bash 命令仍按 Bash 平常的审批规则处理。上传只接受普通文件和目录，文件夹至少要有一个文件，上传起始目录本身时会跳过 `.circus/`。扫描后内容发生变化，上传会失败。

daemon 在第一轮之前就在会话起始目录中准备好 `.circus/`。Git 会忽略它，不属于项目的派生文件写到 `.circus/local/`。

### 投递消息附件

消息的附件到达设备之前，CLI 不会收到这条消息。worker 逐个把附件下载到 `.circus/attachments/<id>/v1/<name>`，再在消息正文后附上一段说明，写明每个附件的名称、类型和设备路径。某个附件下载失败不会阻塞消息：说明里写出原因，并提示模型用 `attachment_read` 重试。一条消息的所有传输共用 120 秒时限。

图片（PNG、JPEG、GIF 和 WebP，按内容识别）还会按消息顺序内联发给模型，每条消息的 base64 总量上限为 5 MB（5000000 字节）。放不下的图片会在说明中标出，仍可从磁盘读取。内联图片保存在 Claude 记录或 Codex rollout 中，因此计入记录上限。30 天清理时，记录和会话保存的视图中的这些图片都会替换为 `[Tool result removed after 30 days]`。

轮次在传输开始前就已开始，所以文件还在传输时用户就能停止。停止会取消传输，这条消息留在队列中，随用户的下一条消息一起交给模型。NOW 消息会先中断正在运行的轮次，再传输附件。详见 [wire/turns.zh.md，"附件投递"](../wire/turns.zh.md#附件投递)。

## 提示词

本节逐字列出 circus 就附件对模型说的内容。系统段落在 `worker/src/prompts/attachments.ts`（快照在 `worker/test/prompts/__snapshots__/`），工具描述和结果在 `worker/src/library/`（快照在 `worker/test/tools/__snapshots__/`）。

### 各会话从哪里拿到

| 会话 | 系统段落 | 工具 |
| --- | --- | --- |
| Claude Code 主会话 | 追加到系统提示中，位于 Ledger 段落之后 | list、read、upload，均已预先允许 |
| Codex 主会话 | 一个 `turn/start.additionalContext` 条目（developer 消息） | `mcp__circus` 命名空间下的 list、read、upload |
| Claude Code 或 Codex agent | 无 | 无 |

这一段不随会话状态变化，因此不会改变提示词前缀。Claude Code 的 CLI 子代理没有附件段落（见[功能](README.zh.md)），但可以调用主线程的附件工具。

### 系统段落

```text
# Attachments
This session holds immutable user files and folder snapshots, plus attachments you create. Message attachments are downloaded to `.circus/attachments/<id>/v<version>/<name>` under the session's start directory. Copies are read-only. Write derived files outside the project under `.circus/local/`.
Use `mcp__circus__attachment_list` to browse attachments and versions and `mcp__circus__attachment_read` to download a copy and view text or images. Use `mcp__circus__attachment_upload` to share files or folders inside the session's start directory. Copy outside files into that directory first. Pass the ID of one you created to publish a new version.
In replies use Markdown links like `[name](circus://attachment/<id>)`. Append a slash and percent-encoded path segments for a folder member. Append `?v=<n>` for a specific version. Without it the link opens the latest version.
```

### 工具描述

| 工具 | 描述 | 参数 |
| --- | --- | --- |
| `attachment_list` | List this session's attachments with source, versions and cleared status or the entries of one folder directory. | `id`: Folder item ID. Omit to list top-level items. `path`: Directory path inside the folder. `page_token`: Next page token from an earlier list result. |
| `attachment_read` | Download an immutable attachment or file to `.circus/attachments/` in the session's start directory, with inline text or image content when possible. | `version`: Version to read. Omit for latest. `id`: attachment ID. `path`: File path inside the folder. Omit to download the whole item. `offset`: First line of inline text, counting from 1. `limit`: Maximum lines of inline text. |
| `attachment_upload` | Upload a local file or folder as a new attachment or version. | `id`: Publish a new version of this model attachment. Keeps its original name and kind. `path`: File or folder inside the session's start directory. Copy outside files into this directory first. `name`: Name for the new attachment. Defaults to the local basename. |

### 工具结果

`attachment_list` 的一页结果，以及文件夹列表：

```text
- [report.txt](circus://attachment/att_example) (att_example, file, model, latest v1, available): v1: 5 bytes, 2026-12-16T00:00:00.000Z

Next page token: page2
```

```text
- Directory "dir", 0 bytes
- [report.txt](circus://attachment/att_example/report.txt) ("report.txt"), 5 bytes
```

`attachment_read` 的结果先给出副本路径，有内联文本或图片时接在后面：

```text
Attachment copy is available at "/project/.circus/attachments/att_example/v1/report.txt" (11 bytes). It is a read-only copy of [report.txt](circus://attachment/att_example?v=1) (attachment att_example). Do not modify it. You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".

1	hello
2	world
```

`attachment_upload` 成功时：

```text
Published attachment [report.txt](circus://attachment/att_example?v=1) (v1).
```

错误和其他内联情况见 `worker/test/tools/__snapshots__/attachment-results.txt`。
