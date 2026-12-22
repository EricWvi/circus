import { tagHighlighter, tags as t } from "@lezer/highlight"

/**
 * The app's one syntax coloring: Lezer's tags to the `code-*` classes that
 * index.css colors for light and dark. The editor uses it through
 * `codeTheme`; code without an editor can pass it to `highlightCode` of
 * `@lezer/highlight` and gets the same colors.
 *
 * A tag not listed takes the class of the one it is a kind of (a modifier is
 * a keyword, a documentation comment a comment). One that is no kind of any
 * of these, such as a variable, has none and shows in `--code-foreground`.
 */
export const codeHighlighter = tagHighlighter([
  { tag: t.comment, class: "code-comment" },
  { tag: [t.keyword, t.operator], class: "code-keyword" },
  // An operator to Lezer, but the dot of `a.b` is no more than punctuation.
  { tag: t.derefOperator, class: "code-plain" },
  { tag: [t.string, t.regexp, t.attributeValue, t.link, t.url], class: "code-string" },
  {
    tag: [
      t.number,
      t.bool,
      t.null,
      t.atom,
      t.self,
      t.escape,
      t.unit,
      t.color,
      t.standard(t.variableName),
      t.standard(t.typeName),
      t.heading,
      t.monospace,
    ],
    class: "code-constant",
  },
  {
    tag: [
      t.function(t.variableName),
      t.function(t.propertyName),
      t.typeName,
      t.className,
      t.macroName,
      t.attributeName,
      t.meta,
    ],
    class: "code-function",
  },
  { tag: [t.tagName, t.quote], class: "code-tag" },
  { tag: t.inserted, class: "code-inserted" },
  { tag: t.deleted, class: "code-deleted" },
  { tag: t.strong, class: "code-strong" },
  { tag: t.emphasis, class: "code-emphasis" },
])
