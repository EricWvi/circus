# 文件

[English](files.md) | 中文

属于 [Web UI 的 API mock](../mock.zh.md)。

mock 在和服务器相同的客户端接口后面提供会话的工作目录（`ListSessionFiles` 和文件预览），实现在 `src/api/mock/session-files.ts`；内容是一个虚构的项目，每个主会话都在自己的目录下拥有它（`src/api/mock/session-files-demo.ts`），以及设备上工作目录之外的几个文件和目录，它的指向外面的链接就指向那里。Web 界面怎样使用它，见[文件](../design/files.zh.md)。和 mock 的其他部分一样，服务器构建里没有它。

## 它像服务器一样做的事

- 列表里目录在前，然后按名字的字节顺序排，包括隐藏的条目，和服务器一样最多 5,000 项；超过时说明列表被截断。它的 `root` 是会话的目录。
- 设备是一个文件系统：工作目录在会话的目录处，下面列出的文件和目录在它之外。路径按操作系统的方式解析，列出目录和预览都一样：链接指到哪里就跟到哪里，相对的目标从链接所在的目录算起，一条路径最多经过 40 个链接（超过就是循环：不存在）。
- 列出目录时，工作目录之内、文字也指向之内的链接按它指向的东西列出，并设置 `symlink`（指向不存在之处时是“其他”）；文字指向外面的链接，以及工作目录之外的目录里的每一个链接，都是“链接”，不带大小：不触碰它的目标（有测试断言列出工作目录时不会读取它之外的任何东西）。每个链接都在 `linkTarget` 里带着它的文字，一个列表按顺序最多带 2 MiB 的目标：放不进剩余额度的目标不带，它后面更短的仍可能放得进，和服务器一样。列出链接的路径会回答它是什么：它的列表、不是目录（是文件）、不存在、没有权限，或者两秒后超时。
- 预览接受相对路径或绝对路径（按字面是干净的；位于会话目录之内的绝对路径和它的相对路径是同一个文件），不限于工作目录之内（`shared/notes.txt` 读的是 `/srv/shared/notes.txt`）。工作目录之外它只知道下面列出的东西，其余的都不存在；预览的路径中间经过一个文件时也是不存在（`README.md/x`，列出目录时则按不是目录拒绝）。
- 它按服务器的顺序拒绝：格式不对或超过 4,096 字节的路径（`FILES_INVALID_PATH`）、不属于这个用户的会话（不存在，`NOT_FOUND`）、agent 的会话（`FILES_MAIN_SESSION_ONLY`）、已归档的会话（`FILES_SESSION_ARCHIVED`）、设备离线的会话（`FILES_DEVICE_OFFLINE`）、工作目录没有准备好的会话（`FILES_FOLDER_NOT_READY`）、不存在的路径（`FILES_PATH_NOT_FOUND`）、对文件的列出请求（`FILES_NOT_DIRECTORY`）、设备用户读不了的目录或文件（`FILES_PERMISSION_DENIED`），以及不响应的挂载点（`FILES_TIMEOUT`，两秒后）。同时进行的第九次设备读取会被立即拒绝（`FILES_BUSY`，预览为 HTTP 429），和服务器拒绝一个用户的第九次读取一样。
- 预览的类型判断和资料空间的一样（最多 1 MiB 的文本、图片、415、413），并在 `X-Circus-File-Size` 里给出文件的完整大小；目录和特殊文件返回 415，不带这个头。拒绝和 HTTP 端点的一样，原因在 `Circus-Error-Reason` 里。
- 状态面板的慢速网络开关会推迟它的调用，和所有调用一样。

## 工作目录

| 路径 | 展示什么 |
| --- | --- |
| `.git/`、`.github/workflows/ci.yml`、`.vscode/`、`.env`、`.gitignore` | 隐藏的条目 |
| `README.md`、`docs/design.md`、`docs/architecture.md` | Markdown |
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

条目 `tabs.files`（在“会话：标签页面板”分类里）展示折叠的树、深层展开、读取失败的目录、被截断的目录、空目录、每种文件的标签页（Markdown、代码、截断的文本、图片、无法预览、已不存在）、“文件”卡片因每种原因不可用、标签页打开时设备离线、从工具卡片打开的文件（`fromCard`）和工作目录之外的文件（`outside`）、尚未弄清的指向工作目录之外的链接（`linkOut`）、作为文件夹打开的 `shared` 及其中的 `latest`（`linkDirectory`）、作为文件打开的 `hosts`（`linkFile`）、打开失败的 `old-build`、`ssl-private` 和 `nfs`（`linkFailed`）、很长的名字，以及手机。这两个都会发送 `file cards`（见[会话](sessions.zh.md)），它的 Read、Edit 和 Write 卡片提到的都是 mock 里有的文件。
