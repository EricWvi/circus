# 对话框

[English](dialogs.md) | 中文

属于[设计规则](../design.zh.md)。

组件位于 [src/components/ui/dialog.tsx](../../src/components/ui/dialog.tsx)，基于 Radix 的 dialog。重命名有现成的专用对话框 [src/components/rename-dialog.tsx](../../src/components/rename-dialog.tsx)：凡是要重命名的东西都用它，不要把标题就地变成输入框。

## 结构

对话框有三部分，顺序始终如下：

```tsx
<Dialog open={open} onOpenChange={setOpen}>
  <DialogContent showCloseButton={false}>
    <DialogHeader>
      <DialogTitle>{t("…title")}</DialogTitle>
      <DialogDescription>{t("…description")}</DialogDescription>
    </DialogHeader>
    <DialogBody>
      {/* every block of content: fields, lists, notices, an error */}
    </DialogBody>
    <DialogFooter>
      <DialogClose asChild>
        <Button variant="outline">{t("common.cancel")}</Button>
      </DialogClose>
      <Button>{t("…confirm")}</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
```

- **DialogHeader**：标题，然后是描述。
- **DialogBody**：header 和按钮之间的所有内容，按块纵向排列。只有标题和描述的确认框可以省略它。如果 body 里只有按条件显示的内容（比如此刻并不存在的错误），它不占空间，所以可以一直留着。
- **DialogFooter**：按钮，右对齐；窄屏上纵向堆叠，主操作在最上面。取消在前，主操作在最后。

## 间距

对话框的所有纵向间距都来自 `dialog.tsx` 顶部的 `spacing` 表。改动其中的值，所有对话框都会跟着变。下面的像素值按 Medium 界面字号计算；它们基于 rem，会随用户的界面字号缩放（参见 README 的[外观](../../README.md#appearance)）。

| 位置 | 数值 |
| --- | --- |
| 标题上方，以及左右两侧 | 20px |
| 标题到描述 | 12px |
| 描述各段落之间 | 8px |
| header 到 body，以及 body 各块之间 | 16px |
| 按钮上方（从 body 算起，没有 body 时从 header 算起） | 12px |
| 按钮下方 | 12px |

每一部分都用自己的外边距和上方的部分拉开距离，所以在 class 名里读到的距离就是看到的距离。

不要在 `DialogContent`、`DialogForm` 或三部分之间加 `gap-*`、`space-y-*` 或外边距，也不要用负外边距抵消父元素加的空间。body 里某一块**内部**的间距（标签和字段之间、列表各行之间）由这一块自己决定。

## 表单

如果 footer 的提交按钮要提交一个表单（在字段里按 Enter 也应提交），用 `DialogForm` 代替普通的 `<form>`：它接替对话框原本那一列的位置，并以同样的方式排布三部分。

```tsx
<DialogContent showCloseButton={false}>
  <DialogForm onSubmit={submit} noValidate>
    <DialogHeader>…</DialogHeader>
    <DialogBody>…</DialogBody>
    <DialogFooter>…<Button type="submit">…</Button></DialogFooter>
  </DialogForm>
</DialogContent>
```

如果表单只包住 body 里的一个字段，按钮靠 `onClick` 起作用，就不需要 `DialogForm`。

请求被拒绝或保存失败时，提示显示在对话框内的字段下方或 body 末尾，对话框保持打开。保存期间对话框无法关闭，按钮处于禁用状态。

## 文本

| 部分 | 字号 | 行高 |
| --- | --- | --- |
| 标题（`DialogTitle`） | 16px，中等字重 | 22px |
| 描述和正文 | 14px | 20px |

`DialogDescription` 放一行文本，或几个 `<p>` 段落（段落间距 8px）；不要用带外边距的 `<span>` 拼段落。加上 `asChild` 时它会渲染为自己的子元素，用于描述本身是列表的情况。

和所有 UI 文字一样，标题、描述和按钮文字都来自 i18n 文案目录，有英文和中文两份。

## 尺寸与滚动

- 宽度：除非对话框另行指定，否则用 `sm:max-w-sm`；更宽的对话框在 `DialogContent` 上用 `sm:max-w-md`、`lg`、`xl` 或 `2xl`。宽度是对话框唯一可以自己决定的东西。
- 高度：对话框最高为窗口高度减去 32px。超过这个高度的对话框整体滚动，滚到底时按钮下方的 12px 依然保留。
- 只滚动某一部分（长列表、预览）的对话框，给 body 的这一部分加 `min-h-0 flex-1`，或者给它单独的 `max-h-*` 加 `overflow-y-auto`，让 header 和按钮始终可见。
- 右上角的关闭按钮（×）默认显示，除非对话框传入 `showCloseButton={false}`；带取消按钮的对话框传 `false`。

## 例外

少数对话框有所不同，各自都有与其内容相关的理由：

| 对话框 | 不同之处 |
| --- | --- |
| 代码预览（`ai-elements/code-preview.tsx`） | 占满窗口；header 是一行（标题、控件、给 × 留的位置），标题用 14px 等宽字体；没有按钮。 |
| agent 的对话框（`session/agent-dialog.tsx`） | 一个 pane（`DialogContent pane`）：里面是一段自己滚动、横跨对话框整个宽度、贴到两边的对话。对话框本身没有内边距；header 自己留边（左边 20px，右边给 × 留位置，第一行和 × 垂直居中对齐），body 占满其余部分。尺寸固定（见 [agent 的对话框](agent-dialog.zh.md)）；窄于 768px 时是全屏面板。间距在 `dialog.tsx` 的 `spacing.pane` 表里。 |
| 添加设备的“已连接”步骤（`devices/add-device-dialog.tsx`） | 居中的状态 header，上下各多出 16px。 |
| 提供方表单（`model-providers/provider-dialog.tsx`） | 切换到字段较少的提供方时，body 会撑高以保持表单原来的高度，这样按钮不会跳动。 |
| 资料空间选择器、记忆导入 | body 里的列表或预览单独滚动。 |
| ChatGPT 登录 | body 有最小高度，内容居中，这样登录中较短的步骤不会让对话框显得局促。 |

新增例外需要同类的理由，在实现处写一条简短注释，并在这里加一行。

## 检查对话框

添加或修改对话框时：

- 在它的 `DialogContent`、`DialogForm`、`DialogHeader`、`DialogBody` 和 `DialogFooter` 附近运行 `grep -n "gap-\|space-y-\|mt-\|mb-" <file>`：这几部分之间不应有任何间距设置。
- 从状态面板打开它（参见 [mock.zh.md](../mock.zh.md)），和另一个同类对话框并排，在两种语言下对比；单看一张截图，看不出它和其他对话框有什么不同。
- 用矮窗口（390×667）试一下：对话框能滚动，没有内容被截掉。
