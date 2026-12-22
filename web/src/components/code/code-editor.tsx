import { lazy, Suspense, useEffect, useEffectEvent, useMemo, useRef, type CSSProperties } from "react"

import { cn } from "@/lib/utils"

import { focusIsFree, type CodeEditorProps, type EditableProps } from "./editable"
import { codeLanguage, loadLanguage } from "./languages"
import { codeText, contentBox, gutterBox, lineBox, lineNumberBox, linesHeight, MAX_HEIGHT, MIN_HEIGHT } from "./metrics"

const Editable = lazy(() =>
  import("./code-editor-view").catch((error: unknown) => {
    // Offline, or replaced by a newer release: the text can still be edited.
    console.error("Failed to load the code editor:", error)
    return { default: PlainEditable }
  }),
)

const codeBox: CSSProperties = { ...codeText, minHeight: `var(${MIN_HEIGHT})`, maxHeight: `var(${MAX_HEIGHT})` }

/** Stands in when CodeMirror can't be loaded: a plain text field, whose Tab and Escape are nothing special. */
function PlainEditable({ value, onChange, placeholder, readOnly, autoFocus, attributes }: EditableProps) {
  const field = useRef<HTMLTextAreaElement>(null)
  // Not the attribute, which takes focus from wherever the user has put it.
  const takeFocus = useEffectEvent(() => {
    if (autoFocus && field.current && focusIsFree(field.current)) field.current.focus()
  })
  useEffect(() => takeFocus(), [])
  return (
    <textarea
      ref={field}
      {...attributes}
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
      placeholder={placeholder}
      readOnly={readOnly}
      spellCheck={false}
      autoCapitalize="none"
      autoComplete="off"
      wrap="off"
      className="field-sizing-content w-full resize-none bg-transparent px-2.5 py-2 outline-none placeholder:text-muted-foreground"
      style={codeBox}
    />
  )
}

/** The text as the editor will show it, uncolored, while CodeMirror loads. */
function Loading({ value, placeholder }: Pick<EditableProps, "value" | "placeholder">) {
  const lines = value.split(/\r\n?|\n/)
  return (
    <div aria-hidden className="flex overflow-hidden" style={codeBox}>
      <div className="shrink-0" style={{ ...gutterBox, ...contentBox }}>
        {lines.map((_, i) => (
          <div key={i} style={lineNumberBox}>
            {i + 1}
          </div>
        ))}
      </div>
      <div className="whitespace-pre text-(--code-foreground)" style={contentBox}>
        <div style={lineBox}>
          {value === "" ? <span className="text-muted-foreground">{placeholder}</span> : lines.join("\n")}
        </div>
      </div>
    </div>
  )
}

/**
 * Edits code: colored, with line numbers, in the user's code font, framed
 * like a Textarea. Tab indents; Escape, then Tab leaves it (and Escape twice
 * does what Escape does around it, such as closing a dialog).
 *
 * CodeMirror is big, so it loads when the first editor shows; until then the
 * same text stands in the same place. See docs/design/code.md.
 */
export function CodeEditor({
  value,
  onChange,
  language: languageName = "text",
  readOnly = false,
  placeholder,
  autoFocus = false,
  minLines = 3,
  maxHeight,
  className,
  id,
  "aria-label": label,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
  "aria-invalid": invalid = false,
  "aria-busy": busy = false,
}: CodeEditorProps) {
  const language = codeLanguage(languageName)
  // Along with the editor, not after it.
  useEffect(() => void loadLanguage(language), [language])

  const attributes = useMemo(() => {
    const all = {
      id,
      "aria-label": label,
      "aria-labelledby": labelledBy,
      "aria-describedby": describedBy,
      "aria-invalid": invalid ? "true" : undefined,
      "aria-busy": busy ? "true" : undefined,
    }
    return Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined))
  }, [id, label, labelledBy, describedBy, invalid, busy])

  const least = linesHeight(minLines)
  return (
    <div
      data-slot="code-editor"
      data-invalid={invalid || undefined}
      className={cn(
        "relative flex min-h-0 w-full flex-col overflow-hidden rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 data-invalid:border-destructive data-invalid:ring-3 data-invalid:ring-destructive/20 dark:bg-input/30 dark:data-invalid:border-destructive/50 dark:data-invalid:ring-destructive/40",
        className,
      )}
      style={
        {
          [MIN_HEIGHT]: maxHeight === undefined ? least : `min(${least}, ${maxHeight})`,
          [MAX_HEIGHT]: maxHeight ?? "none",
        } as CSSProperties
      }
    >
      <Suspense fallback={<Loading value={value} placeholder={placeholder} />}>
        <Editable
          value={value}
          onChange={onChange}
          language={language}
          readOnly={readOnly}
          placeholder={placeholder}
          autoFocus={autoFocus}
          attributes={attributes}
        />
      </Suspense>
    </div>
  )
}
