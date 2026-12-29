# 焦点环

[English](focus.md) | 中文

属于[设计规则](../design.zh.md)。

焦点环是画在拥有键盘焦点的控件周围的一圈轮廓，让用键盘移动的人看到下一次按键会落在哪里。用鼠标或手指的人看得到自己指着哪里，不需要焦点环；点击之后留下一圈环，只会像是出了错。所以 Web UI 只在用户用键盘导航时画焦点环，文本框则始终画。

## 键盘导航

键盘导航是整个应用共用的一个状态，而不是每个控件各自的属性：

- **开始**于移动焦点或选择的按键：Tab（带不带 Shift 都算）、方向键、Home、End、PageUp 和 PageDown。在文本框（见[文本框](#文本框)）和终端里只有 Tab 会开始它：那里其他这些键移动的是光标，不是焦点。同时按着 Ctrl、Alt 或 Meta 的按键不算，输入法组字时用到的按键也不算。
- **结束**于任何一次指针按下：鼠标按键、触摸、触控笔。
- **其他按键不改变它**：Escape、Enter、空格和打字。用鼠标打开、再用 Escape 关闭的菜单，把焦点还给触发按钮时不显示焦点环；一直在按 Tab 的人用 Escape 关闭菜单时，触发按钮上会显示焦点环。

`src/lib/input-modality.ts` 保存这个状态，并把它标在根元素上（`<html>` 上的 `data-keyboard-nav`）。离开终端的两个快捷键会主动开始它：Ctrl+` 隐藏面板、把焦点交给标题行的开关，Ctrl+Shift+` 把焦点移到标签栏里这个终端的标签页。它们代替的是被终端里的程序拿走的 Tab 键（见[终端](terminal.zh.md)）。

只靠浏览器自己的 `:focus-visible` 不够。它把 Escape 当作键盘操作，所以用鼠标打开的菜单用 Escape 关闭后，触发按钮会出现焦点环；它还把脚本在任何指针输入之前放置的焦点（自己打开的对话框、状态面板的 play）当作键盘焦点，所以抽屉里的第一个按钮会出现焦点环。

## 规则

- **焦点环**照常用 Tailwind 的 `focus-visible:` 变体来写。`src/index.css` 为整个应用重新定义了这个变体：它的意思是根元素处于键盘导航时的 `:focus-visible`，或者文本框上的 `:focus-visible`。每一处 `focus-visible:` 都遵循它，它的 group、peer 和 `has-` 形式也一样（`group-focus-visible:`、`peer-focus-visible/name:`、`has-focus-visible:`、`group-has-focus-visible/name:`）。重新定义的变体把条件包在 `:where()` 里，所以它的规则和 Tailwind 原来的一样重，和其他状态相比的胜负也和以前一样。
- **浏览器默认的轮廓**在键盘导航之外也不画：`index.css` 的 base 层里有一条规则，从文本框以外的每个元素上去掉它。获得焦点却没有自己设置样式的容器（焦点落在抽屉内容本身上时），点击后不会显示轮廓。对话框和抽屉的内容本来就有 `outline-none`，所以键盘导航时也不显示。
- **键盘焦点带出来的东西**遵循同一条规则：一行或一条消息在有键盘焦点时显示的操作按钮，用 `has-focus-visible:`（或它的 group 形式），而不是点击也会触发的 `focus-within:`。工具提示（`ui/tooltip.tsx`）只在键盘导航时因获得焦点而打开，所以指针关闭菜单或抽屉后焦点回到它的触发按钮时不会打开；悬停照常打开它，信息提示（`InfoTip`）按下时也会打开。新会话页面的编排者复选框按同样的条件在键盘焦点下显示说明。
- **任意选择器会绕过这个变体。** `has-[:focus-visible]:` 和 `[&_.name:focus-visible]:` 直接写了浏览器的伪类，所以不遵循这条规则：改写成 `has-focus-visible:`、`group-has-focus-visible/name:` 和 `[&_.name]:focus-visible:`。剩下的直接写法都和文本框有关（命令面板的搜索框、输入组里的控件），那里浏览器的伪类正是下面的例外所要的。

## 文本框

文本框是接收打字的元素：可编辑的 input、textarea 或 contenteditable 元素（CSS 的 `:read-write`）。有焦点的文本框始终显示焦点环，鼠标点击之后也显示，因为用户需要看到打字会落在哪里。只读的 input 在这里不算文本框。

有两处例外，保持文本框以前的表现：

- 页面或对话框打开时放在文本框上的焦点（`useQuietAutoFocus`，它设置 `data-quiet-focus`）在焦点离开过这个文本框一次之前不显示焦点环：这不是用户自己的操作。
- 在某个操作之后用脚本把焦点移进文本框（某个操作把回合交还给用户之后回到输入框、用了建议之后回到字段）时传入 `focusVisible: lastInputWasKeyboard()`，所以点击之后字段不显示焦点环。

## 编写组件

- 用 `focus-visible:` 写焦点环，别的什么都不加；不要自己再加一个是否在用键盘的条件。
- 不要靠移动焦点来隐藏焦点环：既不阻止焦点回到弹出层的触发按钮（在 `onCloseAutoFocus` 里 `preventDefault`），也不把它移到别处，也不传 `focusVisible: false`。焦点去哪里由它自己的理由决定：用户接下来需要的控件、Tab 顺序、已经不在的控件。是否显示焦点环是这条规则的事。`useOverlayFocus` 和 `useReturnFocus` 把焦点还给打开弹出层的东西。
- 同在 `input-modality.ts` 里的 `lastInputWasKeyboard()` 和 `lastInputWasTouch()` 用来决定焦点去哪里（让键盘用户接着进入字段；不弹出触屏键盘），不用来决定焦点环。

## 状态面板

状态面板的全局开关“键盘导航”（场景 URL 里的 `mockKeyboard=1`）为当前标签页保持键盘导航开启：页面表现得像用户在用键盘导航，指针输入也不会结束它。打开它可以查看任何场景里的焦点环。关闭时（默认），play 用脚本操作页面，不显示焦点环，和鼠标用户看到的页面一样。见[状态面板](../mock/states-panel.zh.md)。

## 检查

- `src/lib/input-modality.test.ts` 覆盖哪些按键开始键盘导航、什么结束它，以及开关的保持。
- 在浏览器里（Playwright）按获得焦点的元素的计算样式来判断有没有焦点环，而不是看 `:focus-visible`，它可能匹配却没有画环：Tailwind 的焦点环是有扩展、没有模糊的 `box-shadow`；浏览器的焦点环是 `outline`；有些字段还会改变 `border-color`。同时截图，亮色和暗色都要。
- 用鼠标：打开一个菜单，用 Escape 关闭，或点击外面关闭；触发按钮拥有焦点，没有焦点环。打开一个抽屉或对话框：关闭按钮上没有焦点环，周围没有轮廓；点击其中的文本框：文本框显示焦点环。
- 用键盘：按 Tab 走遍一个页面，每一站都显示焦点环。用 Enter 打开一个菜单，用 Escape 关闭：触发按钮显示焦点环。在任意位置按一次鼠标：焦点环消失。
- 一个 play（任何带抽屉或对话框的场景）：没有焦点环；打开开关后有焦点环。
- 在生产构建（`VITE_CIRCUS_BACKEND=server`）里，构建出的 CSS 中 `focus-visible` 的规则写作 `:where([data-keyboard-nav] *,:read-write):focus-visible`。搜索不含 `data-keyboard-nav` 的 `:focus-visible`，只能找到上面那些和文本框有关的选择器以及 `data-quiet-focus`。
