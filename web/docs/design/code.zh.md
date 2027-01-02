# 代码

[English](code.md) | 中文

属于[设计规则](../design.zh.md)。

Web UI 里凡是代码都用 CodeMirror 6 这一个组件。worktree 初始化脚本的编辑器就是它，它的解析器还为所有代码块上色：工具卡片、审批、Markdown 中的围栏、资料空间的预览、设置里的字体预览。变更文件的差异也用它（见[变更](changes.zh.md)）。只读文件查看器随后也会用它。它们共用这里描述的配色和语言，所以代码在各处颜色一致。相关文件都在 [src/components/code/](../../src/components/code/)，只有代码块例外，它是 `src/components/ai-elements/code-block.tsx` 中的 `CodeBlock`：

| 文件 | 内容 |
| --- | --- |
| `code-editor.tsx` | `CodeEditor`，平时要用的组件：外框，以及 CodeMirror 加载期间显示的文本 |
| `code-editor-view.tsx` | CodeMirror 本身，按需加载 |
| `editable.ts` | props，以及给对话框用的 `focusEditorOnOpen` |
| `highlight.ts` | `codeHighlighter`：哪种 token 对应哪个 class |
| `theme.ts` | `codeTheme`：配色和 CodeMirror 的外观，合成一个扩展 |
| `metrics.ts` | 字体、行高和内边距，供编辑器及其占位使用 |
| `languages.ts`, `languages/` | 语言、它们的别名和文件名，以及每种语言如何加载 |
| `use-code-lines.ts` | `useCodeLines`：把代码块的文本变成带颜色的行，上色完成前为纯文本 |
| `static-highlight.ts` | 不借助编辑器给代码上色的模块，按需加载 |
| `find-text.ts` | 查找预览文本的模块（`@codemirror/search` 的 `SearchCursor`），按需加载 |

## 颜色

每个 token 会得到一个 class（如 `code-keyword`），`src/index.css` 用 CSS 变量给这个 class 上色，变量在浅色和深色主题下各有一个值。CodeMirror 并不知道当前是哪个主题。要改颜色就改变量，别处都不定义颜色。

| 变量 | 上色对象 |
| --- | --- |
| `--code-foreground` | 所有没有自己颜色的东西：变量、标点 |
| `--code-comment` | 注释、脚本的 `#!` 行 |
| `--code-keyword` | 关键字、运算符 |
| `--code-string` | 字符串、正则表达式、链接 |
| `--code-constant` | 数字、`true`、`null`、内置名称、命令的选项 |
| `--code-function` | 函数、命令、类型、属性 |
| `--code-tag` | 标签、引文 |
| `--code-inserted`, `--code-deleted` | diff 的行 |

这些值取自 GitHub 的主题。这些主题是为 TextMate scope 设计的，而 Lezer 的 token 分类更粗，所以少数片段没有自己的颜色：函数参数、JSON 和 YAML 的键、Python 装饰器；`cd` 和 `echo` 看起来也和其他命令一样。

编辑器的其余部分使用应用的颜色：行号列用 `--muted` 和 `--border`，选区和匹配的括号用 `--ring`，光标用 `--foreground`，当前行也用它，只是极淡。外框（边框、焦点环、校验不通过时的红色）沿用 Textarea 的样式。

代码使用用户设置的代码字体和字号（`--font-mono`、`--code-font-size`）。

## 语言

`codeLanguage(name)` 把一个名称（比如围栏开头写的语言名）对应到我们支持的某种语言。它按名称和别名精确匹配，不区分大小写，其余名称一律当作纯文本。CodeMirror 自己的匹配（`LanguageDescription.matchLanguageName`）是模糊的，而且会把 LaTeX 当成 `plaintext`：不要用它，也不要用 `@codemirror/language-data`。

`fileLanguage(path)` 给出文件的语言（用于资料空间的预览、Read 工具的卡片）：先看已知的完整文件名（`Dockerfile`、`go.mod`，不区分大小写），否则看扩展名；其余文件一律是纯文本。

| 语言 | 别名 | 文件 |
| --- | --- | --- |
| `text` | `plain`, `plaintext`, `txt` | `*.txt`, `*.text` |
| `typescript` | `ts`, `mts`, `cts` | `*.ts`, `*.mts`, `*.cts` |
| `tsx` | | `*.tsx` |
| `javascript` | `js`, `mjs`, `cjs`, `node` | `*.js`, `*.mjs`, `*.cjs` |
| `jsx` | | `*.jsx` |
| `python` | `py`, `python3`, `py3` | `*.py`, `*.pyi`, `*.pyw` |
| `go` | `golang` | `*.go`, `go.mod`, `go.work` |
| `rust` | `rs` | `*.rs` |
| `java` | | `*.java` |
| `cpp`（也包括 C） | `c`, `c++`, `cc`, `cxx`, `h`, `hpp`, `cuda`, `arduino` | `*.c`, `*.h`, `*.cc`, `*.cpp`, `*.cxx`, `*.c++`, `*.hh`, `*.hpp`, `*.hxx`, `*.h++`, `*.cu`, `*.ino` |
| `json` | `jsonc`, `json5` | `*.json`, `*.jsonc`, `*.json5` |
| `yaml` | `yml` | `*.yaml`, `*.yml` |
| `toml` | | `*.toml` |
| `ini` | `properties`, `dosini`, `cfg`, `conf`, `dotenv`, `env`, `editorconfig`, `gitconfig` | `*.ini`, `*.cfg`, `*.conf`, `*.properties`, `*.env`, `.env`, `.editorconfig`, `.gitconfig`, `.npmrc` |
| `html` | `htm`, `xhtml` | `*.html`, `*.htm`, `*.xhtml` |
| `css` | | `*.css` |
| `scss` | | `*.scss` |
| `sass` | | `*.sass` |
| `less` | | `*.less` |
| `sql` | | `*.sql` |
| `postgresql` | `postgres`, `pgsql`, `plpgsql` | `*.pgsql` |
| `mysql` | `mariadb` | |
| `sqlite` | `sqlite3` | |
| `markdown` | `md`, `gfm` | `*.md`, `*.markdown`, `*.mdown`, `*.mkd` |
| `xml` | `svg`, `xsd`, `xsl`, `xslt`, `plist` | `*.xml`, `*.svg`, `*.xsd`, `*.xsl`, `*.xslt`, `*.plist`, `*.rss`, `*.atom`, `*.csproj`, `*.fsproj`, `*.vbproj` |
| `php` | | `*.php`, `*.phtml` |
| `shell` | `bash`, `sh`, `shellscript`, `zsh`, `ksh`, `console`, `shell-session`, `sh-session`, `shellsession`, `terminal` | `*.sh`, `*.bash`, `*.zsh`, `*.ksh`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.envrc` |
| `diff` | `patch`, `udiff` | `*.diff`, `*.patch` |
| `dockerfile` | `docker`, `containerfile` | `*.dockerfile`, `*.containerfile`, `Dockerfile`, `Containerfile` |
| `ruby` | `rb` | `*.rb`, `*.rake`, `*.gemspec`, `*.ru`, `Gemfile`, `Rakefile`, `Podfile`, `Vagrantfile`, `Brewfile` |
| `swift` | | `*.swift` |
| `kotlin` | `kt`, `kts` | `*.kt`, `*.kts` |
| `csharp` | `cs`, `c#` | `*.cs`, `*.csx` |
| `scala` | | `*.scala`, `*.sc` |
| `dart` | | `*.dart` |
| `objectivec` | `objc`, `objective-c`, `obj-c` | `*.m`, `*.mm` |
| `protobuf` | `proto`, `proto3` | `*.proto` |
| `lua` | | `*.lua` |
| `perl` | `pl` | `*.pl`, `*.pm` |
| `r` | | `*.r` |
| `powershell` | `ps1`, `pwsh`, `posh` | `*.ps1`, `*.psm1`, `*.psd1` |
| `nginx` | `nginxconf` | `nginx.conf` |
| `cmake` | | `*.cmake`, `CMakeLists.txt` |
| `haskell` | `hs` | `*.hs` |
| `groovy` | `gradle` | `*.groovy`, `*.gradle`, `Jenkinsfile` |
| `julia` | `jl` | `*.jl` |
| `latex` | `tex` | `*.tex`, `*.sty` |

TypeScript、TSX、JavaScript、JSX、Python、Go、Rust、Java、C 和 C++、JSON、YAML、HTML、CSS、SCSS、Sass、Less、各种 SQL、Markdown、XML 和 PHP 是 `@codemirror/lang-*` 包里的 Lezer 语法。其余语言（包括 TOML 和 ini）用的是 CodeMirror 从其第 5 版移植过来的 mode（`@codemirror/legacy-modes`）。不使用第三方语法：GraphQL、HCL 和 Terraform、Nix、Zig、Makefile、CSV、日志以及（作为代码的）Mermaid 都按纯文本显示。PHP 和在文件里一样，从 `<?php` 起才上色；没有 `<?php` 的片段按 HTML 处理。按 Markdown 上色时，其中嵌入的代码保持纯文本。

要添加一种语言，在 `languages.ts` 里加一行，写明它的别名、文件和加载函数。这个文件在主包里，所以只能以类型方式导入 CodeMirror：

- **Lezer 语法**：在 `languages/` 中放一个只导出 `Language` 的模块（如 `languages/python.ts`），用 `import()` 加载。不要直接导入整个包，否则它附带的编辑器功能（补全、lint）也会被带进来。
- **旧版 mode**：`legacy(name, () => import(mode))`。mode 给 token 起的名字未必契合我们的配色；`languages/legacy.ts` 里的 `RENAMES` 以我们的语言名为键，对它们重新命名（shell 的命令算函数，Ruby 的类算类型，ini 文件的值算字符串）。添加新 mode 前，先用样例检查它的 token 名。

`languages.test.ts` 检查没有哪个名称同时属于两种语言，并且每种语言都能加载。

## CodeEditor

```tsx
<CodeEditor
  language="shell"
  value={script}
  onChange={setScript}
  minLines={8}
  maxHeight="50vh"
  aria-label={t("…")}
/>
```

- **`value`、`onChange`**：文本，用法和 Textarea 一样。如果新的 `value` 不是来自 `onChange`，它会作为单独的一步替换文本，可以撤销。换行符不是 `\n` 的文本在被编辑之前保持原样，编辑后统一为 `\n`。
- **`language`**：名称或别名。
- **`readOnly`**：不可编辑，但保留焦点，用于表单保存期间。
- **`minLines`、`maxHeight`**：编辑器在这两者之间随文本长高，超过上限后在内部滚动。如果分到的空间比文本需要的少（在带 `min-h-0` 的列里），它也会缩小并滚动。长行横向滚动，不自动换行。
- **`aria-label`** 或 **`aria-labelledby`**：二者必须有其一；`<label for>` 关联不到它。`aria-describedby`、`aria-invalid`、`aria-busy` 和 `id` 同样会加到获得焦点的元素上。
- **`placeholder`**、**`autoFocus`**。

### 键盘

| 按键 | 作用 |
| --- | --- |
| Tab、Shift+Tab | 把当前行或选中的各行缩进一级，或退回一级 |
| Escape，然后在 2 秒内按 Tab 或 Shift+Tab | 离开编辑器 |
| 2 秒内按两次 Escape | 执行 Escape 在编辑器外层的作用：关闭对话框 |
| Enter | 换行，缩进与上一行相同；从不提交表单 |

只要文本中有任意一行以 tab 开头，每一级缩进和新行的缩进就用 tab，否则用空格，每级两个。这会随着编辑、粘贴或重新载入的文本而变化。如果某次编辑后文本里不再有任何缩进，就沿用之前的方式。tab 在 shell 脚本里很重要：结束 `<<-EOF` 的 `EOF` 前面可以是 tab，但不能是空格。

编辑器自己截住第一次 Escape，所以外层的对话框不会关闭；两次之间有输入就重新计数。编辑器的描述会告诉屏幕阅读器如何离开它。只读时，Tab 和 Escape 的行为和在其他地方一样。

### 在对话框中

- 编辑器设了 `autoFocus` 时，把 `focusEditorOnOpen` 传给对话框的 `onOpenAutoFocus`。编辑器加载完成前，焦点在对话框上；加载完成后焦点交给编辑器，除非用户已经把焦点移到了别处。
- 编辑器下方出现的提示占用的是编辑器的空间，因此对话框及其按钮原地不动（`ProjectSectionDialog` 的 `keepsSize`）。

## 加载

CodeMirror 压缩后约 100 KB，所以不放在主包里。第一个编辑器出现时，`CodeEditor` 才导入 `code-editor-view.tsx`，同时加载语言。在此之前，同一段文本以无颜色的形式显示，带行号，位置和大小都相同（两者的尺寸都取自 `metrics.ts`）。如果 CodeMirror 加载失败，就换成普通的文本输入框：这时 Tab 移到下一个控件，第一次 Escape 就关闭对话框，和其他输入框一样，描述里也不再提这些按键。

只有用 `import()` 加载的模块，才能在类型之外导入 `@codemirror/*` 或 `@lezer/*`；`src/test/production-build.test.ts` 检查页面首次加载的内容里没有这些，并且构建产物里完全没有 shiki。

## 代码块

`CodeBlock` 显示只供阅读的代码：一条命令、工具的输出、一个文件、Markdown 中的围栏。它不挂载编辑器。`useCodeLines` 用对应语言解析文本（`language.parser.parse`），把语法树和 `codeHighlighter` 交给 `@lezer/highlight` 的 `highlightCode`，由它给出每段文本及其 class；颜色由 `index.css` 里的 class 提供，不需要挂载主题。

```tsx
<CodeBlock code={output} language="json" capHeight scrollLabel={path} preview={…} />
```

- **`language`**：名称或别名，和编辑器一样。
- **`showLineNumbers`**：显示行号，使用代码字体。
- **`capHeight`**：为 `true` 时代码最多显示十行，为数字时最多显示这么多行；更长的代码在一个边缘渐隐的框里滚动。`scrollLabel` 是这个框的可访问名称。
- **`preview`**：代码显示不全时出现一个放大按钮，在大对话框里打开代码（需要外层有 `CodePreviewProvider`）。设为 `button: "header"` 时，代码块没有角落按钮，而是在标题栏里放一个 `CodeBlockEnlargeButton`，传给它的参数与传给代码块的相同。
- **`followTail`**：让不断增长的代码（任务的输出、正在流式写入的围栏）的末尾保持可见，直到读者滚离末尾；滚回末尾后重新跟随。
- **`plain`**：从不上色，用于变化太频繁的代码（仍在持续输出的内容）。
- **`streaming`**：仍在写入、边增长边上色的代码（比如围栏）：完成前不放进缓存。
- **子元素**显示在代码上方：比如围栏的标题栏。

文本立即显示，没有颜色，但尺寸和位置已经是最终的；`static-highlight.ts` 和语言加载完成后颜色才出现，其他一切都不变。第一个上色的代码块会加载 CodeMirror 核心（与编辑器共用）、`@lezer/highlight` 和该语言：聊天中常见的语言里，最大的是 TypeScript，压缩后约 35 KB。两者都加载好以后，短代码（不超过 4 KiB）在渲染时就直接上色，所以再次出现的代码块不会闪一下。上色后的行存在所有代码块共用的缓存里（300 个代码块、8 Mi 字符的代码），以语言和完整文本为键。资料空间的预览不走这个缓存。

超过 256 KiB（`HIGHLIGHT_MAX_CHARS`）的代码不上色。在此以下，解析按时间片进行（每片 8 ms）：200 KiB 的 TypeScript 分片解析总共约 150 ms，而一次性解析会让页面卡住约 90 ms。由语法树生成各行（对整段文本调用 `highlightCode`）和绘制这些行都不分片：一个很长的代码块拿到颜色时，页面在这两步上仍各会卡一下（250 KiB 的 TSX 每步约 110 到 120 ms，与绘制同一段无颜色的代码相当）。不断增长的代码块从改动处重新解析，复用上一次的解析结果（`TreeFragment`）；每个代码块同时只跑一个解析，期间新到的内容等这次解析完成后再上色。新的末尾上色之前，前面的行保留原有颜色，新文本先以纯文本显示。结果没变的行保留原来的片段，因此 React 只重绘有变化的行。

### 预览中的文本

标签页面板里文件的文本（单个文件的标签页、资料空间文件或附件的预览、Markdown 的源码）是带行号的 `CodeBlockBody`，它的 `wrap` 跟随标签页的“自动换行”开关（见[预览的标题行](tab-panel.zh.md#预览的标题行)）。默认不换行：代码块和最长的一行一样宽，预览的内容区横向滚动，行号随所在的行一起滚动；换行时，一行的后续部分接在它自己的文字下面，而不是行号下面。切换时，原来视野里的第一行仍是视野里的第一行。

### 查找

预览的文本可以查找：查找框（`components/find-box.tsx`，终端用的也是它）浮在预览内容区的右上角，盖在文本上；焦点在标签页内容里时，按标题行的“查找”或查找键（Ctrl+F，macOS 上是 ⌘F）打开它（见[预览的标题行](tab-panel.zh.md#预览的标题行)）。查找由 `components/library/text-find.ts` 完成，它拿到文本、`CodeBlockBody` 的 `<code>`（它的子元素就是各行）和文本滚动所在的框（在 `CodePreview` 里通过 `preview-find-context.ts` 的 `usePreviewTextFind`）。

- **匹配**：纯文本，不区分大小写，没有正则表达式，也没有选项，用 `@codemirror/search` 的 `SearchCursor` 在由预览各行组成的 `Text` 上查找（`find-text.ts`，第一次查找时和 CodeMirror 的其他部分一样用 `import()` 加载）。只查找预览显示的内容：被截断的文件只查前 1 MiB。匹配不会跨行：输入框只有一行。
- **不卡住页面**：查找按时间片进行，每片 8 ms（每步读 64 Ki 个字符，被步的边界切开的匹配只找到一次），时间片之间页面空闲。第一片在按键时就运行，所以短文件的计数随按键一起出现；新的按键会取消正在进行的查找。在 mock 的 1 MiB 日志上，有 17,000 到 123,000 个匹配的查找从按键到出现计数要 70 到 110 ms，没有哪个任务让页面卡住超过 50 ms：一次按键的事件持续 16 到 32 ms。没有防抖。
- **从哪里开始**：从视野里第一行或其后的第一个匹配开始；查询变长时从当前匹配开始（继续输入时停在它附近）。Enter（或查找框的向下箭头按钮）到下一个匹配，Shift+Enter（或它的向上箭头按钮）到上一个，到头后绕回。输入法正在组字时，Enter 和 Escape 交给输入法。
- **标记**是页面的 CSS Custom Highlight 注册表里覆盖各行文字的范围：`find-match` 标出匹配，`find-current` 标出当前匹配，画在其他标记之上（`index.css` 里的 `::highlight()`、`--find-match` 和 `--find-current`，和终端的颜色相同）。标记不会让任何一行重新渲染，在匹配之间跳转也不会改动各行的 DOM：一步就是移动一个范围再滚动一下。最多标出 1,000 个匹配，即最前面的那些；计数仍然包括全部，超出的部分只在跳到时标出当前那一个。各行的元素变化时（颜色出来、切换“自动换行”）标记会重新绘制，查找框关闭时标记也随之消失。不支持这个 API 的浏览器什么都不标，其余功能照常。
- **滚动**：当前匹配滚动到可见处，只滚动必要的距离，不换行时也会横向滚动（相当于 `block: "nearest", inline: "nearest"`；范围没有 `scrollIntoView`），落在查找框下面时会滚到框的下方。查找框打开期间，文本的第一行上方多出和查找框一样高的空间，同一帧里滚动位置也加上同样的距离，所以打开时屏幕上什么都不动；前几行里的匹配也就能从框下面滚出来。关闭时两者都去掉，在顶部允许的范围内保持显示的内容不动。
- **计数**显示“3 / 12”，或者“无结果”（输入框变红）。它占的宽度等于文本所能有的最长计数（文本长度的位数）和“无结果”中较宽的一个，所以数字变化时宽度不变。查找框窄时（18rem 的面板、手机），计数先让出空间，缩到紧凑的形式（“3/12”）；然后是输入框，从 11rem 缩到 7rem；再然后计数被截断，最窄可以缩到没有（`components/find-count.ts` 的 `countRoom`，按输入框和计数共有的空间计算）。这时它的宽度只取决于查找框的宽度和最长的计数，所以用户输入或跳转时仍然不变。
- **状态**：查找框是否打开和查询内容属于预览，只在它显示同一个文件时保留：换一个文件（文件夹里的文件、返回、另一个版本）会关闭并清空它，Markdown 显示为渲染效果时会关闭它，切换标签页或重新加载后就不再记得。

### 命令的输出

工具卡片上命令的输出，不论是 Codex 的命令还是 Claude Code 的 Bash 调用，都是一个 `CommandOutput`（`components/session/command-output.tsx`）：“输出”标题下一个限高的代码块。命令运行期间，代码块是 `plain` 的，跟随末尾（`followTail`），每帧最多重绘一次：Codex 的输出随流式写入显示；Bash 显示 worker 实时发布的最后 8 KiB，开头被省略后，上方显示“只显示输出的末尾”。命令结束时，它的输出（Bash 是它的结果）在同一个代码块里取代实时文本，随后上色：卡片不会收起，对话也不会移动。

### Markdown 中的围栏

Streamdown 的 `code` 组件换成了我们自己的（`components/ai-elements/markdown-code.tsx`）：四个 Markdown 渲染器（消息、推理、Ledger 正文、资料空间的 Markdown 预览）都传入 `codeComponents`；在由 Mermaid 插件绘制 `mermaid` 围栏的地方，则传入 `codeComponentsWithDiagrams`。围栏是一个带行号的 `CodeBlock`，最多显示 20 行（约等于 Streamdown 原先给它的 400 像素），并带标题栏：先是围栏开头所写的语言名，然后是按钮，即放大按钮和复制按钮（`CopyButton`），复制按钮始终在最后。放大按钮打开预览对话框，显示围栏的代码、颜色和行号，标题是原样写出的语言名（普通标题，不是路径），没写语言时为“代码”。只有提供了对话框（`CodePreviewContext`）的地方才有这个按钮：会话页面及其中的对话和标签页面板里有，Ledger 正文和记忆页面里没有。围栏没有角落按钮（`button: "header"`）。它的预览 id 来自 `useId`：只要围栏还在显示就保持不变，所以对话框关闭时焦点能回到它的按钮上；两个内容相同的围栏，id 也不同。围栏流式写入期间，已打开的对话框会显示不断增长的代码并跟随末尾，和运行中任务的输出一样。

仍在流式写入的围栏（`useIsCodeFenceIncomplete()`）是一个跟随末尾（`followTail`）的 `streaming` 代码块：高度超过上限后，新行（包括最后一行）始终可见，直到读者滚离末尾；流结束时它停在原处不动。Streamdown 的这个标记针对的是 Markdown 块而不是围栏：同一块里后面的围栏正在流式写入时，前面已经完整的围栏可能再次被标为 streaming，这时它停在读者离开时的位置。行内代码和数学公式仍由 Streamdown 自己渲染；在绘制图表的地方，`mermaid` 围栏也是。在其他地方，`mermaid` 围栏按代码显示。

## 查看器、diff

- **查看器或 diff** 各自是一个独立的 CodeMirror 视图，放在与 `code-editor-view.tsx` 同样方式加载的模块里，使用 `codeTheme` 和 `loadLanguage`。diff 特有的部分（改动的行、折叠的区域）在 `theme.ts` 中用 `--code-inserted` 和 `--code-deleted` 上色（`diffTheme`）。
- **差异**是 `components/changes/diff-view.tsx`，按需加载：merge 包（`@codemirror/merge`），并排用 `MergeView`，行内用 `unifiedMergeView`，只读，没有改动的连续部分折叠，包自己的文字通过 CodeMirror 的 phrases 使用界面语言。它的改动在服务器的 hunk 之内计算（`hunk-changes.ts`）。它在预览的正文里上下滚动（编辑器随文本长高），所以查找框是预览的；横向由一条浮在可见区域底部、不占空间的滚动条带着两侧一起滚动；行内时可以用自动换行改为换行（并排时从不换行：对应的行保持在同一行上）。新文本会重建编辑器，画出的和直接打开一样，读者的位置和展开的部分随之带过去。见[变更](changes.zh.md#差异标签页)。

## 检查

- 在两种主题、两种界面语言下截图：一段包含多种语言围栏的对话（mock 的魔法词 `code fences`）、一张工具卡片、设置里的字体预览、资料空间的预览、带围栏的 Ledger 正文。
- 拦住对 `static-highlight`（或 `code-editor-view`）的请求，在颜色出现前后测量代码块的各行及其后的内容（`boundingBox()`）；测量正在流式写入的围栏：标题栏和新行上方的各行都不动。
- 在编辑器的 DOM 测试里，先在所有测试之前调用 `preloadCodeEditor`，再用 `src/test/code-editor.ts` 中的辅助函数读写文本。代码块的颜色按真实时钟出现：用 `waitFor` 等某个 class（`.code-keyword`）出现。
- 在 DOM 测试里测预览的查找：先在所有测试之前调用 `preloadTextFind`，每个测试前后调用 `stubHighlights`（`src/test/find.ts`）：happy-dom 没有 Custom Highlight API，这个替身会记下标出的范围。`text-find.test.ts` 检查匹配、时间片和标记的上限。
