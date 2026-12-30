# 文件

[English](files.md) | 中文

属于 [Web UI 的 API mock](../mock.zh.md)。

mock 在和服务器相同的客户端接口后面提供会话的工作目录（`ListSessionFiles`、文件预览、两种查找 `SearchSessionFiles` 和 `SearchSessionFileContents`、下载，以及 `SaveSessionFileAsAttachment`），实现在 `src/api/mock/session-files.ts`（查找在 `src/api/mock/session-files-search.ts`）；内容是一个虚构的项目，每个主会话都在自己的目录下拥有它（`src/api/mock/session-files-demo.ts`），以及设备上工作目录之外的几个文件和目录，它的指向外面的链接就指向那里。Web 界面怎样使用它，见[文件](../design/files.zh.md)。和 mock 的其他部分一样，服务器构建里没有它。

## 它像服务器一样做的事

- 列表里目录在前，然后按名字的字节顺序排，包括隐藏的条目，和服务器一样最多 5,000 项；超过时说明列表被截断。它的 `root` 是会话的目录。
- 设备是一个文件系统：工作目录在会话的目录处，下面列出的文件和目录在它之外。路径按操作系统的方式解析，列出目录和预览都一样：链接指到哪里就跟到哪里，相对的目标从链接所在的目录算起，一条路径最多经过 40 个链接（超过就是循环：不存在）。
- 列出目录时，工作目录之内、文字也指向之内的链接按它指向的东西列出，并设置 `symlink`（指向不存在之处时是“其他”）；文字指向外面的链接，以及工作目录之外的目录里的每一个链接，都是“链接”，不带大小：不触碰它的目标（有测试断言列出工作目录时不会读取它之外的任何东西）。每个链接都在 `linkTarget` 里带着它的文字，一个列表按顺序最多带 2 MiB 的目标：放不进剩余额度的目标不带，它后面更短的仍可能放得进，和服务器一样。列出链接的路径会回答它是什么：它的列表、不是目录（是文件）、不存在、没有权限，或者两秒后超时。
- 预览接受相对路径或绝对路径（按字面是干净的；位于会话目录之内的绝对路径和它的相对路径是同一个文件），不限于工作目录之内（`shared/notes.txt` 读的是 `/srv/shared/notes.txt`）。工作目录之外它只知道下面列出的东西，其余的都不存在；预览的路径中间经过一个文件时也是不存在（`README.md/x`，列出目录时则按不是目录拒绝）。
- 它按服务器的顺序拒绝：格式不对或超过 4,096 字节的路径（`FILES_INVALID_PATH`）、不属于这个用户的会话（不存在，`NOT_FOUND`）、agent 的会话（`FILES_MAIN_SESSION_ONLY`）、已归档的会话（`FILES_SESSION_ARCHIVED`）、设备离线的会话（`FILES_DEVICE_OFFLINE`）、工作目录没有准备好的会话（`FILES_FOLDER_NOT_READY`）、不存在的路径（`FILES_PATH_NOT_FOUND`）、对文件的列出请求（`FILES_NOT_DIRECTORY`）、设备用户读不了的目录或文件（`FILES_PERMISSION_DENIED`），以及不响应的挂载点（`FILES_TIMEOUT`，两秒后）。同时进行的第九次设备读取会被立即拒绝（`FILES_BUSY`，预览为 HTTP 429），和服务器拒绝一个用户的第九次读取一样。
- 预览的类型判断和资料空间的一样（最多 1 MiB 的文本、图片、415、413），并在 `X-Circus-File-Size` 里给出文件的完整大小；目录和特殊文件返回 415，不带这个头。拒绝和 HTTP 端点的一样，原因在 `Circus-Error-Reason` 里。
- 状态面板的慢速网络开关会推迟它的调用，和所有调用一样。

## 查找

- 两种查找都像 ripgrep 那样遍历工作目录：递归，不跟随链接，跳过 `.git` 目录以及它的 `.gitignore` 和 `.ignore` 跳过的东西（名字在任何深度都算；末尾带斜杠的只对目录；带斜杠的路径从顶层算）：这里是 `node_modules/`、`logs/` 和 `.env`。隐藏文件会被查找；设备用户读不了的目录被跳过；列表里有但已删除的文件不算。
- 按名字：用空白分隔的每个词都作为相对路径的子串出现（不区分大小写）；排序和设备一样（文件名里匹配的词多的在前，然后是词按输入顺序出现的，然后是更短的，然后是字节顺序）；最多 200 个，超过时 `truncated`。`docs claude` 第一个找到的是 `docs/agents/claude-code.md`。
- 在内容中：只查文本文件（没有 NUL 字节，是有效的 UTF-8），按路径排序，每一行匹配带着它的匹配处（UTF-16 偏移）；区分大小写、全字匹配（模式两边加 `\b`）和正则表达式（JavaScript 的，和 ripgrep 的足够接近）；最多 200 个文件和 2,000 行，超过时 `truncated`。超过 512 字节的行按设备发送的样子返回：以第一处匹配为中心的 512 字节，靠边时向内移，`cut`。JavaScript 无法编译的正则表达式会被拒绝（`FILES_INVALID_QUERY`），消息是 ripgrep 的格式（`regex parse error: …`）。
- 先按列出目录的顺序检查会话；然后是空的查询、比设备接受的更长的查询（按名字 256 字节，在内容中 1,024 字节），或者带换行或 NUL 的查询（`FILES_INVALID_QUERY`）。
- 每次查找先等待 mock 延迟的两倍（测试里没有延迟）；被取消的调用会停止（`canceled`）；同一个会话的新查找（不论哪一种）会取代还在等待的那个（`FILES_SEARCH_SUPERSEDED`）。查找不计入设备读取。
- preset：`nosearch` 让设备没有 ripgrep（`FILES_SEARCH_UNAVAILABLE`）；`searchtimeout` 让每次查找在两秒后超时（`FILES_TIMEOUT`）。

## 取走文件

- **下载**是文件全部内容的 `data:` URL（mock 不提供 HTTP），每个文件只生成一次并保留（最近 16 个）；读不了的路径下载为空。
- **另存**接受预览接受的路径，并像预览那样拒绝（会话的检查、格式不对的路径、不存在、没有权限），还拒绝不是普通文件的路径（`FILES_NOT_REGULAR`）。然后设备“读取”文件，用时是 mock 延迟的八倍（测试里没有延迟），文件成为会话的一个新的用户附件，用文件的名字，每次都是新的，名字相同也一样（mock 资料空间的 `addDeviceFile`，它像上传那样检查附件的余量：`TOO_MANY_ATTACHMENTS`、`STORAGE_FULL`）。一台设备一次只发送一个文件：一个另存进行期间，第二个会被拒绝（`FILES_BUSY`）。
- preset：`saveslow` 让设备读取一分钟（另存进行中的状态）；`savetoolarge` 把每次另存都按太大拒绝（`FILES_TOO_LARGE`），`savechanged` 按读取时发生了变化拒绝（`FILES_CHANGED`），`savebusy` 按繁忙拒绝（`FILES_BUSY`）。
- **在某个目录里的终端**：mock 的 CreateTerminal 在同一台设备上解析 `directory`（见[终端](terminals.zh.md)）。

## 工作目录

| 路径 | 展示什么 |
| --- | --- |
| `.git/`、`.github/workflows/ci.yml`、`.vscode/`、`.env`、`.gitignore` | 隐藏的条目 |
| `README.md`、`docs/design.md`、`docs/architecture.md` | Markdown |
| `docs/agents/claude-code.md`、`docs/agents/codex.md` | 在它们自己的文件夹里按名字找到（`docs claude`） |
| `assets/icons/icon-000.svg` … `icon-239.svg` | 比按名字查找返回的更多的文件（`icon`） |
| `assets/app.min.js` | 一行远比内容查找整行返回的上限长，`thumbnail` 在它中间：被截取的行 |
| `assets/thumbnails.csv` | 比预览更长的文本（1.2 MB），含 `thumbnail` 的行比内容查找返回的更多，`checksum` 只在它最后一行，超出前 1 MiB |
| `src/main.ts`、`src/lib/hooks.ts`、`src/lib/thumbnail.py`、`src/server/handler.go`、`Cargo.toml`、`ci.yml` | 几种语言的代码 |
| `src/lib/deep/a/b/c/d/e/f/innermost_module_with_a_long_name.rs` | 很深的树 |
| `docs/a-file-whose-name-goes-on-…-in-its-tab.md` | 很长的名字 |
| `assets/logo.png` | 图片 |
| `assets/Inter.woff2` | 二进制文件：无法预览 |
| `logs/thumbnails.log` | 比预览更长的文本（1.3 MB）：在 1 MiB 处截断 |
| `node_modules/` | 5,041 项：列表在 5,000 项处截断 |
| `empty/` | 空目录 |
| `private/` | 设备用户读不了的目录 |
| `tmp/scratch.txt` | 列表里有，但读取前已被删除：已不存在 |
| `current` → `src`、`notes.md` → `docs/design.md` | 指向工作目录之内的链接 |
| `dangling-link` → `nowhere` | 工作目录之内指向不存在之处的链接：“其他” |
| `shared` → `/srv/shared` | 指向外面一个有好几层的目录的链接，那里还有它自己的链接（`latest` → `reports/2026/q4`） |
| `hosts` → `/etc/hosts` | 指向外面一个文件的链接 |
| `old-build` → `/opt/build/output` | 指向外面不存在之处的链接：不存在 |
| `ssl-private` → `/etc/ssl/private` | 指向外面一个设备用户读不了的目录的链接 |
| `workspace` → `..` | 指向工作目录的父目录的链接，那里又包含工作目录：点多深就有多深 |
| `nfs` → `/mnt/nfs` | 指向外面一个不响应的挂载点的链接：超时 |
| `vendor/pkg-000` … `pkg-559` → `/srv/shared/./././…`、`vendor/store` → `/srv/shared` | 560 个指向外面的链接，每个的文字 4,011 字节：最后那些放不进列表 2 MiB 的目标额度，不带目标（照样可以弄清）；后面短的 `store` 仍带着自己的目标 |
| `thumbnailer.sock` | 套接字：“其他” |

## 工作目录之外

| 路径 | 展示什么 |
| --- | --- |
| `<home>/.gitconfig`（`<home>`：会话目录里的 `/home/<用户>` 或 `/Users/<用户>`，否则是 `/root`） | 主目录里的文件 |
| `/etc/hosts` | `/etc` 下的文件 |
| `/etc/shadow` | 设备用户读不了的文件 |
| `/etc/ssl/private/` | 设备用户读不了的目录 |
| `/srv/shared/notes.txt`、`/srv/shared/reports/2026/q3/summary.md`、`/srv/shared/reports/2026/q4/summary.md`、`/srv/shared/reports/2026/q4/sizes.csv`、`/srv/shared/latest` → `reports/2026/q4` | 链接 `shared` 指向的地方 |
| `/mnt/nfs/` | 不响应的挂载点：对它的任何读取都会超时 |
| 上面这些目录，以及会话目录所在的各级目录（`/`、`/etc`、`/srv/shared`、`<home>`、会话目录的父目录） | 目录：415 |
| 其他任何路径，比如 `<home>/.config/missing.toml` | 不存在 |

设备离线的会话（toolbox 的 `dotfiles-go`）、已归档的会话（使用 `archived` preset 的 `archived-1`）和工作目录没有准备好的会话（`workspaces` preset 的 `folders-slow-link`）会像服务器那样被拒绝。

## 让它离线

脚本可以用 `window.__circus_mock_files__.setOffline(true)` 让所有设备的文件服务离线（传 `false` 恢复）；状态面板的 play 通过 `setMockFilesOffline` 来做，用来展示“文件”标签页打开期间设备离线时显示的那一行。设备本身保持原样。

## 状态面板

条目 `tabs.files`（在“会话：标签页面板”分类里）展示折叠的树、深层展开、读取失败的目录、被截断的目录、空目录、每种文件的标签页（Markdown、代码、截断的文本、图片、无法预览、已不存在）、“文件”卡片因每种原因不可用、标签页打开时设备离线、从工具卡片打开的文件（`fromCard`）和工作目录之外的文件（`outside`）、尚未弄清的指向工作目录之外的链接（`linkOut`）、作为文件夹打开的 `shared` 及其中的 `latest`（`linkDirectory`）、作为文件打开的 `hosts`（`linkFile`）、打开失败的 `old-build`、`ssl-private` 和 `nfs`（`linkFailed`）、很长的名字、手机；以及查找：打开（`search`）、按名字（`searchFiles`、`searchFilesMore`）、在内容中（`searchContent`、`searchContentCut`）、没有结果（`searchNone`）、无效的模式（`searchInvalid`）、太长（`searchTooLong`）、没有 ripgrep（`searchUnavailable`，`nosearch` preset）、超时（`searchTimeout`，`searchtimeout` preset）、在某一行打开的文件（`searchLine`）和超出显示范围的行（`searchLinePast`）；以及取走文件：文件和文件夹的菜单（`rowMenu`、`rowMenuDirectory`）、在 `src/lib` 中打开的终端（`openInTerminal`）、无法预览的文件上的“另存为附件”和“下载”（`take`）、正在另存（`saving`，`saveslow` preset）、完成（`saved`）和失败（`saveFailed`，`savechanged` preset）。`fromCard` 和 `outside` 会发送 `file cards`（见[会话](sessions.zh.md)），它的 Read、Edit 和 Write 卡片提到的都是 mock 里有的文件。
