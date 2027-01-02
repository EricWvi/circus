# issue、远程模式、Ledger、记忆、资料空间与会话附件

[English](project-features.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

## issue

issue 只存在于标签页的内存中；不加 `?mock=team` 时，所有项目都没有 issue，issue 列表为空。项目的 Ledger 和 issue 关闭时，读取它的 issue 会以 `failed_precondition`（“issues are off for this project”）失败，和服务器一样；已有的 issue 仍会保留。`?mock=team` 给 circus 加上团队的 issue（`src/mock/issues.ts`，由 `src/api/mock/issues.ts` 按服务器的筛选、排序、分页 token 和拒绝规则读取），除 #7 和 #8 外都由 `brave-otter` 创建，团队里的 agent 是参与者（每个都链接到它的只读会话）。每个 issue 有一个负责人，显示在列表行和 issue 标题处（会话还在时链接到该会话），也可以没有负责人；负责人的变更在时间线中显示为单行条目：

| issue | 类型、优先级 | 状态 | 显示内容 |
| --- | --- | --- | --- |
| #1 Review the worker protocol before v0.3 | 任务，P1 | 打开 | #2 和 #3 的父 issue（两个子 issue 中已关闭一个）；正文里有引用（`#2`、`#3`、`D3`、`D10`），也有看起来像引用但保持为文字的写法（代码里的 `#4`、URL 片段、`&#6;`、`C#7`、一个代码块） |
| #2 A worker that lost its lease can still write events | 缺陷，P0 | 打开 | 依赖 #4；有一条 `opus-12-review` 写的长 Markdown 评论（表格、代码块、列表） |
| #3 Docs describe the current session states | 任务，P2 | 已关闭 | 正文以 `## 总结` 开头，这是已关闭的 issue 必须满足的 |
| #4 Flaky end-to-end specs | 缺陷，P1 | 打开 | `e2e-flaky` 在三天前发的 60 条评论，超过一页（50 条）；之后 `brave-otter` 把它交接给了 `quiet-heron`（在第二页） |
| #5 QUIC transport for the worker link | 想法，P3 | 打开 | `brave-otter` 两天前放弃了它：没有负责人 |
| #6 Benchmark the thumbnailer with libvips | 任务，P2 | 打开 | `brave-otter` 放弃了它，随后 `quiet-heron` 接手这个无人负责的 issue 并发表评论 |
| #7 Retry device jobs after a lost link | 缺陷，P2 | 打开 | 由已删除的会话 `calm-finch` 创建；`quiet-heron` 从 `calm-finch` 手里接了过来 |
| #8 Clean up stale directories | 想法，P3 | 打开 | 由 `calm-finch` 创建，负责人仍是它：负责人没有可以链接的会话 |

负责人：`brave-otter` 负责 #1 到 #3，`quiet-heron` 负责 #4、#6 和 #7，`calm-finch` 负责 #8，#5 没有负责人。

`brave-otter` 汇总自己的 agent 时提到了 #1 到 #4，所以聊天消息中的引用（带预览的链接）在那里也能看到。

`?mock=manyissues` 给 `palace` 加 70 个 issue（56 个打开，超过列表一页的 50 个），都由 `calm-finch` 创建，没有负责人。最近更新的三个展示团队的 issue 不会出现的情况：#1 没有正文，#2 的正文引用了 #1 和不存在的 `#99`，#3 的类型和优先级未指定（更新版本的服务器可能发送这样的值）。

## 远程模式

在远程模式下，Claude Code 在 worker 上运行，而它的文件和 shell 工具在用户的设备上运行，以 `device` MCP 服务器工具的形式提供（`mcp__device__bash`、`_read`、`_write`、`_edit` 和 `_task_stop`），输入与原生工具相同。模型可以用 MCP 名称调用，也可以用映射到 MCP 名称的原生名称调用；审批里写的始终是 MCP 工具名；结果是 MCP 内容块，而不是原生工具的记录。`?mock=remote` 在当次页面加载中，往 circus 项目里添加一个位于 `eric-mbp` 上的会话 `Remote demo: tidy up the screenshot importer`，尽管那台机器有 worker，它仍以远程模式运行（这类机器上的种子会话通常是本机模式）（`src/api/mock/sessions.ts` 中以 `device` 结尾的部分）。它的第二轮用两种名称各调用一遍：一次带 `cd` 的 bash 调用（结果带有 Claude Code 的 `# Environment update` 块）、读取一个文本文件、读取一张图片（一个图片块，外加一条说明 worker 把图片存在哪里的备注）、一次编辑、一次写入，以及一次失败的 bash 调用（一个带 `is_error` 的纯字符串结果）。第三轮请求批准用 `mcp__device__bash` 执行 `git push`；批准后，重试同样以 `mcp__device__bash` 运行。Web 把这些全部显示为原生工具。

## Ledger

Ledger 同样只存在于标签页的内存中（`src/api/mock/ledger.ts`，演示数据在 `src/mock/ledger.ts`），每次页面加载时重建。`circus` 有十六条决策，分布在几个目录里（其中一个是嵌套目录），并带有历史：一条决策被编辑过很多次（它的历史要分页），一条被移动过，一条改过标题，还有一些关联了代码提交。正文用到了列表、表格、代码、链接（绝对、相对和 `mailto:`）、原始 HTML、一张图片，以及对已有决策、缺失决策和 `palace#D1` 的引用。`palace` 有两条决策，`toolbox` 没有。决策的历史写明每个版本的作者和来源会话：`Which Vite version does web use?`、`Spike: QUIC transport for the worker link` 和 `Fix flaky auth token refresh tests` 的提交链接到这些会话（会话名就是作者），一个后来被删除的会话的提交保留它的名称（`quiet-heron`）但不带链接，`import` 和 `orchestrator` 的提交不来自任何会话。`?mock=stress` 在当次页面加载中给 `palace` 加两条决策：`Layout torture`（长单词、行内代码、标题、链接、深层嵌套的列表和引用、脚注）和 `Large body`（约 250 KiB，含约 25,000 个引用）。`?mock=ledgeredges` 让 `toolbox` 只有一条决策（摘要使用单数形式），共 25 个版本：倒数第 20 个版本，也就是历史第一页的最后一个，移动了这条决策并改了标题，所以在下一页载入更早的版本之前，它会显示移动到了哪里，并标明标题已改；其中一个版本既没有作者也没有会话（“not from a session”）。`?mock=ledgeroff` 关闭 `toolbox` 的 Ledger 和 issue，效果同在设置里关闭：新标签页里的 Ledger 和 Issue 卡片消失，两个页面都提示功能已关闭。

会话的 Ledger diff 每一侧最多完整发送 256 KiB，更长的一侧在超出一个字节处截断并标记为已截断，和服务器一样。`?mock=ledgerstates` 添加一组会话，它们的快照覆盖会话页面能显示的每种状态（`src/api/mock/ledger-states.ts`，快照在 `session-ledger.ts`），每个会话按展示的内容命名为 `Ledger demo: …`：准备中；正在应用合入、丢弃和同步（这四个各带一处未合入的改动，因为只有改动过 Ledger 的会话标题行才有 Ledger 按钮）；待收集（其中一个在 toolbox 中、位于离线的 `eric-win` 上，所以合入要等设备）；一条被删除的决策，带有删除、修改和移动的文件；大到无法完整显示的 diff（一个每侧在 256 KiB 处截断的修订、一个行数超过 diff 比较上限的修订、一个差异大到来不及比较的修订）；只有修订（合入不分配编号）；三次在竞争中失败的合入（就在合入前，一次收集打开了另一个 changeset、主线前进了，或 integrator 丢弃了改动，所以合入分别以 `CHANGESET_CHANGED`、`NOT_FAST_FORWARD` 或 `NO_CHANGES` 被拒绝一次）；以及除 `permission_denied` 外每种错误各一个失败的快照（`permission_denied` 由 `Fix flaky auth token refresh tests` 展示）。

## 记忆

项目记忆同样只存在于标签页的内存中（`src/api/mock/memory.ts`，演示数据在 `src/mock/memory.ts`），每次页面加载时重建；只有从设备导入会写入它。`circus` 有八个文件和三十个提交，所以历史要分页：一个约 240 行的 `MEMORY.md` 索引（超过会话会加载的 200 行），各种 front matter 类型的文件（`user`、`feedback`、中文写的 `project`、`reference`），一个没有 front matter 的文件，一个 front matter 无法解析的文件，以及 `untrusted-html.md`，其中的原始 HTML、图片和链接都不能执行、加载或跳转（但它指向 `user_role.md` 的链接会打开那个文件，和索引里指向记忆文件的链接一样）。每个提交都有作者和摘要，写法与服务器相同：演示会话（会话名就是作者）、一个后来被删除的会话（它的提交仍以 `brisk-birch` 为作者；页面不链接它），以及一次由 worker 做的修改（`cloud-runner`，即打开该 changeset 的 worker）；`old_notes.md` 先被添加，后来被删除。`palace` 有两个文件，由 Eric 从 `palace-builder` 导入（第一个提交，没有会话），后来被一个会话修改过。`toolbox` 没有文件。

`circus` 还有四个等待 integrator 处理的记忆 changeset，记忆页面会列出它们：一个以主线头部为基线（可以快进）但有两个问题，两个落后于主线（其中一个来自已删除的会话），还有一个由 worker 打开（没有会话，从未收集过）。其他项目没有 changeset，所以页面不显示这个列表。

`?mock=memoryedges` 让 `toolbox` 只有一个 `MEMORY.md`，它不为空，所以导入会被拒绝（按钮会先做这项检查）。它的当前版本不到 200 行，但超过 25,000 个字符（字符上限）；它的第一个版本是一整行、比上限还长（不完整行的情况），是直接在主线上手工写入的：没有会话、没有作者、没有摘要。有两个 changeset 在等待：一个来自会话，尚未收集；一个由 worker 打开。

### 从设备导入

记忆为空时（比如 `toolbox` 或新项目），记忆页面上的“从设备导入”可用。每个位置的 id 由项目、设备和路径决定（`src/api/mock/state.ts` 中的 `mockLocationId`），所以修改位置的设备或路径后，id 也会变。预览和导入都读取位置所在的设备（`src/api/mock/memory-import.ts`）：离线设备（`eric-win`）以离线失败，未知的位置 id 以不属于该项目失败；其余情况下，原生记忆目录是 `<home>/.claude/projects/<key>/memory`，其中 key 是把位置路径里除字母和数字外的字符都替换成 `-` 得到的（home 是 `/home/eric`，macOS 上是 `/Users/eric`）。设备在那里找到什么，取决于位置路径中最先出现的下列词：

| 路径包含 | 结果 |
| --- | --- |
| `not-git` | 不是 Git 仓库（没有原生目录） |
| `no-memory` | 原生目录不存在 |
| `unreadable` | 目录无法读取 |
| `busy` | daemon 正忙于另一次扫描 |
| `io-error` | 读取失败 |
| `bad-request` | daemon 拒绝请求（无效请求） |
| `too-many` | 超过上限：240 个条目，96 kB |
| `too-large` | 超过上限：150 个条目，2.4 MB |
| `timeout` | 没有答复：三秒后超时 |
| `nothing` | 只有会被排除的文件，所以没有可导入的内容 |
| `no-index` | 演示文件，但没有 `MEMORY.md`（保留项目自己的索引） |
| `changing` | 演示文件，在第一次扫描后改动一次，所以预览后的第一次导入会因内容已变而被拒绝 |
| `slow` | 演示文件，两秒后才返回 |
| `racing` | 演示文件，但第一次扫描期间有会话合入了一个记忆文件，所以预览提示记忆不为空 |
| `rebound` | 扫描期间位置的绑定发生变化（不属于该项目） |
| `single` | 一个可导入的文件，和一个因当前 Web 不认识的原因被排除的文件（用于单数形式） |
| `mystery` | 当前 Web 不认识的失败码 |

其他路径都会找到演示用的原生记忆：`MEMORY.md` 和四个可导入的文件，外加七个被排除的文件，每个对应一种跳过原因（不允许的名称、两个仅大小写不同的名称、文件过大、不是 UTF-8、链接）。原生文件名与要保留的 `MEMORY.md` 仅大小写不同时，也会被排除。导入是用户的一次提交（`Import native memory from <device>:<directory>`，没有会话），包含的文件与预览列出的完全一致，并像服务器一样按以下顺序拒绝：主线头部或文件与预览时不同时为 `changed`，其次是 `memory_not_empty`，再次是 `nothing_to_import`。页面只在预览显示记忆为空且列出了文件时才允许导入，所以后两种拒绝只会出现在页面不会发出的导入请求上（预览会显示同样的提示）；它们由 `src/api/mock/memory.test.ts` 覆盖。要试某个词，就在项目设置里给 `toolbox` 添加一个路径包含该词的位置（在 `devbox` 上），然后从它导入。只有项目所有者可以预览或导入：其他人会以 `permission_denied` 被拒绝，未知项目则是 `not_found`。

## 资料空间

资料空间（`/library`）同样只存在于标签页的内存中（`src/api/mock/library.ts`），每次页面加载时重建，且只在当前标签页可见。演示所有者初始有十个文件和两个文件夹：`project-archive` 的嵌套目录里有 301 个文件（`docs/design/diagrams`、`src/components/ui`，以及 `assets/icons` 下的 150 个图标，恰好一页条目），`design-mockups` 里有六个。`thumbnail.py` 是从 `Migrate thumbnailer to libvips` 的一个附件存进来的，`benchmarks.csv` 则来自一个后来被删除的会话，条目列表会注明这些来源。用量统计的是：资料空间条目、用户各会话的 transcript（每个会话按一个代表大小计，再加上它在这里记录的内容；只读的那个会话已达 256 MiB 上限）、会话的附件（所有版本，直到被清除），以及尚未提交的文件夹上传，配额为 20 GiB。上传按模拟的时间进行，速度约每秒 6 MiB，每次至少两秒半，期间显示进度；mock 只保存大小，不保存内容，所以下载得到的是一个简短的文本文件。服务器会拒绝的请求，mock 也拒绝，并像服务器那样说明原因（通过 Connect 时为 ErrorInfo，通过 HTTP 时为 `Circus-Error-Reason` 头）：超出配额、同时发起第五个上传请求或第五个未完成的文件夹上传、第 10000 个条目、不合规则的名称或路径。未提交的文件夹上传在创建 24 小时后过期，或在最后一次文件上传一小时后过期；离开页面（或退出登录）会立即中止本标签页里未完成的上传。文件名（或文件夹内文件路径的最后一段）中包含下列词时会触发失败：

- `fail`：上传进行到一半时失败一次，带服务器的错误消息；之后点“重试”会成功；
- `busy`：以同时上传过多为由被拒绝两次，所以客户端自动重试也被拒绝；之后点“重试”会成功；
- `diskfull`：每次都以服务器磁盘已满为由被拒绝；
- `overloaded`：以服务器繁忙为由被拒绝一次（503）；之后点“重试”会成功；
- `toolarge`：以超过 2 GB 为由被拒绝，模拟服务器在读取请求体时发现它超出了上限（浏览器事先就知道文件过大时会直接拒绝）；
- `expire`（文件夹中的文件）：发送该文件时，所在的文件夹上传过期一次；点“重试”会重新声明文件夹并成功。

预览（在会话页面的标签页面板里）像服务器一样根据内容判断类型（`src/api/mock/library-content.ts`）：上传的文件保留发送时的内容；演示文件的内容按文件名编造。`notes.md` 是一份 Markdown，带原始 HTML（一个 script、一张带 `onerror` 的图片）和一张外部图片，这些都不能执行或加载；`build.log` 超过 1 MiB，所以预览会被截断；`screenshot 2026-11-30.png` 和归档中的 PNG 是一张小图；`logo.svg`（以及归档中的 `docs/design/diagrams/overview.svg`）是带 script、`onload` 处理函数、`foreignObject` 和外部资源加载的 SVG，只能当作图片显示；`thumbnail.py` 以及 `.ts`、`.json` 文件是代码；`quarterly-report.pdf`、`.gz`、`.parquet`、`.fig` 和字体文件没有预览（415）。

`?mock=storagehigh` 让演示所有者的存储用量超过 80%，`?mock=storagefull` 让它超出配额，两者都在当次页面加载中加一个装满大文件的 `vm-backups` 文件夹。`?mock=manyitems` 添加 60 个较早的文件（超过列表的一页）、`photo-dump`（`raw` 目录下有 1,200 张照片，超过文件夹条目的一页）、一个只有一个文件的文件夹，以及 `bench-results`，一个从 `Migrate thumbnailer to libvips` 的附件存进来的文件夹。`?mock=itemsfull` 把条目上限设为演示所有者当前的条目数，所以下一次上传会以条目过多被拒绝。超出配额时，上传会被拒绝，每个会话的下一轮都以存储已满为由等待，直到删除某个条目、某次上传或某个会话，使用量重新回到配额以下。

## 会话附件

主会话的附件和资料空间存放在同一个标签页的内存里（`src/api/mock/library.ts`），但与资料空间条目分开。通过输入框上传的文件会成为会话的附件（在新会话的输入框中是待用附件，由会话的第一条消息取走，否则 24 小时后丢弃）；在输入框里选择的资料空间条目（或文件夹中的某个文件）会被复制成一个附件。SendMessage 像服务器一样检查附件 id：必须是本会话的或待用的附件，不能已被清除、不能重复、不能超过十个（否则 `attachment_ids` 报 `invalid_argument`），每个会话最多 1000 个，待用的最多 100 个（`TOO_MANY_ATTACHMENTS`）。和服务器一样，它在调用末尾、即请求发出后一步，才一并取走附件并记录输入，所以在此期间读取时，还看不到会话里有这个待用附件。消息的 INPUT_ACCEPTED 和 USER 会列出这些附件。附件被清除之前，每个版本都计入配额；把某个版本存进资料空间会新建一个注明来源会话的条目；删除会话会删除它的附件。

`?mock=attachments` 给 circus 添加 `Benchmark the thumbnails`（`src/api/mock/attachments-demo.ts`），它的消息带有 `old-trace.json`（后来已被清除：名称和版本还在，但内容无法读取）、`dashboard.png` 和文件夹 `fixtures`，回复中链接了模型的附件 `report.md` 的三个版本。
