# Git

[English](git.md) | 中文

属于[Web UI 的 API mock](../mock.zh.md)。

mock 通过和服务器相同的客户端接口提供会话的仓库（`GetSessionGitStatus`、`GetSessionGitDiff`，`src/api/mock/session-git.ts`），内容来自一份示例变更（`src/api/mock/session-git-demo.ts`），每个位置（会话的工作目录）第一次读取时生成一份。Web UI 怎么使用它见[变更](../design/changes.zh.md)。和 mock 的其他部分一样，服务器构建里没有它。

## 和服务器一样的行为

- 状态包含 HEAD（`main`，跟踪 `origin/main`，超前 2 个提交）、三个分组，各自按路径的字节顺序（路径的 UTF-8，每个预设都是）排序，合计最多 5,000 个文件（冲突在前，然后暂存，然后未暂存），计数是完整的，列表少于计数时 `truncated`。摘要不列文件。
- 差异包含状态里列出的那项变更、两侧内容，以及 git 按三行上下文切出的 hunk（没有行的一侧从前一行开始），只有两侧都是文本或不存在时才有 hunk。
- 按服务器的顺序拒绝：格式不对的路径或侧（`GIT_INVALID_PATH`）、不属于该用户的会话（`NOT_FOUND`）、agent 的会话（`GIT_MAIN_SESSION_ONLY`）、已归档的会话（`GIT_SESSION_ARCHIVED`）、设备离线（`GIT_DEVICE_OFFLINE`）、工作目录没准备好（`GIT_FOLDER_NOT_READY`）；然后是没有 git（`GIT_UNAVAILABLE`）、仓库外的差异（`GIT_NOT_REPOSITORY`；状态则回答 `repository: false`），以及那一侧没有变更的路径（`GIT_PATH_NOT_CHANGED`）。
- 每次读取等待 mock 的延迟；状态面板的慢网络开关会像对其他调用一样延迟它。

## 示例变更

文件示例里有的文件，它在工作区的那一侧就是文件标签页读到的那个文件（见[文件](files.zh.md)）。

| 路径 | 分组 | 显示什么 |
| --- | --- | --- |
| `Cargo.toml` | 暂存 | 新增 |
| `docs/agents/codex.md` | 暂存 | 从 `docs/agents/claude-code.md` 复制 |
| `docs/architecture.md` | 暂存 | 由 `docs/overview.md` 重命名，并有修改 |
| `internal/store/store.go` | 暂存 | 行很多，四个相距很远的 hunk：中间的部分折叠 |
| `src/lib/hooks.ts` | 暂存和未暂存 | 暂存后又在工作区修改 |
| `src/legacy/old-client.ts` | 暂存 | 删除 |
| `.github/workflows/ci.yml` | 未暂存 | 只改了权限：已经没有差异 |
| `README.md`、`src/main.ts`、`src/server/handler.go` | 未暂存 | 修改（`README.md` 有两个 hunk） |
| `assets/logo.png`、`assets/Inter.woff2` | 未暂存 | 二进制（修改、未跟踪） |
| `assets/thumbnails.csv` | 未暂存 | 超过 1 MiB |
| `current` | 未暂存 | 文件变成了链接（`T`） |
| `notes.md` | 未暂存 | 链接指向了别处：两个目标 |
| `scripts/build.bat` | 未暂存 | 只有换行符变了：之前是 CRLF，现在是 LF |
| `docs/windows.md` | 未暂存 | 换行符变了（CRLF → LF），还改了一行；有一行长到需要横向滚动或换行，还有一段会折叠 |
| `vendor/protocol` | 未暂存 | 子模块：两个提交 |
| `src/lib/thumbnail.py` | 未暂存 | 未跟踪 |
| `tmp/scratch.txt` | 未暂存 | 删除 |
| `src/lib/flaky.ts` | 未暂存 | 列出了，但读取差异时变更已经不在 |
| `src/lib/deep/a/b/c/d/e/f/…rs`、`docs/a-file-whose-name-goes-on-…md` | 未暂存 | 很深的路径（树里合成一行）、很长的名字 |

## 预设

| 预设 | 仓库是什么样 |
| --- | --- |
| `gitclean` | 没有更改 |
| `gitnone` | 没有仓库（卡片不可用） |
| `gitmerge` | 正在合并：三个冲突文件（双方添加、双方修改、对方删除）和两个已暂存 |
| `gitrebase` | 在分离的 HEAD 上正在变基，一个冲突文件 |
| `gitdetached` | 分离的 HEAD |
| `gitnoupstream` | 没有上游的分支 |
| `gitdiverged` | 比上游多 3 个提交、少 12 个 |
| `gitmany` | 再多 5,210 个未跟踪文件：状态在 5,000 处截断 |
| `gitsubdir` | 会话在上一级仓库的 `app/` 里工作：变更在 `app/` 下，`go.work` 和 `docs/ops.md` 在它外面 |
| `gitslow` | 每次读取要四秒 |
| `gitfail` | 每次读取都以服务器自己的失败告终 |
| `nogit` | 设备没有 git（`GIT_UNAVAILABLE`） |
| `gitunsafe` | Git 拒绝读取所有仓库：它们属于设备上的另一个用户（`GIT_UNSAFE_REPOSITORY`） |

## 状态面板

条目 `tabs.changes`（在「会话：标签页面板」类别里）显示有数量的卡片（`card`）、没有数量的（`cardClean`）、不可用的（`cardDisabled`、`cardNoGit`、`cardUnsafe`），列表和树形的标签页（`tree`）、一行的菜单（`menu`）、没有更改（`clean`）、没有仓库（`notRepository`）、没有 git（`noGit`）、仓库被拒绝（`unsafe`）、读取失败（`failed`）、读取很慢（`slow`）、合并（`merge`）、变基（`rebase`）、分离 HEAD（`detached`）、没有上游（`noUpstream`）、超前且落后（`diverged`）、在 5,000 处截断（`many`）和工作目录在子目录中（`subdirectory`）。条目 `tabs.diff` 在全屏视图里并排显示 `store.go`，用开关选择的行内（`inline`）、窄面板里的行内（`narrow`）、下一处更改（`next`）、查找框（`find`），以及每种状态：`lineEndings`、`lineEndingsToo`、横向滚动的长行（`longLines`）和行内自动换行（`wrap`）、`added`、`deleted`、`untracked`、`renamed`、`copied`、`conflict`、`binary`、`tooLarge`、`submodule`、`link`、`typeChanged`、`same`、`gone`、`failed` 和仓库被拒绝（`unsafe`）。
