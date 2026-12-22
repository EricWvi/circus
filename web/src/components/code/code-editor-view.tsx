import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from "@codemirror/commands"
import { bracketMatching, indentUnit, type Language } from "@codemirror/language"
import { Annotation, Compartment, EditorState, StateField } from "@codemirror/state"
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as placeholderText,
} from "@codemirror/view"
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { focusIsFree, type EditableProps } from "./editable"
import { loadLanguage } from "./languages"
import { codeTheme } from "./theme"

/** Marks a change that came in as a new `value`, which `onChange` doesn't report back. */
const fromValue = Annotation.define<boolean>()

const SPACES = "  "

/**
 * What the text is indented with: tabs as soon as a line starts with one
 * (the end of a shell's `<<-EOF` may follow tabs, never spaces), otherwise
 * two spaces. An edit that leaves no line indented, such as taking back the
 * only indentation there was, doesn't change it.
 */
const indentation = StateField.define<string>({
  create: (state) => (/^\t/m.test(state.doc.toString()) ? "\t" : SPACES),
  update(unit, tr) {
    if (!tr.docChanged) return unit
    const text = tr.newDoc.toString()
    if (/^\t/m.test(text)) return "\t"
    return tr.annotation(fromValue) || /^ /m.test(text) ? SPACES : unit
  },
  provide: (field) => indentUnit.from(field),
})

/** How long after Escape a Tab leaves the editor: as long as CodeMirror's own handling of the two. */
const LEAVE_MS = 2000

/**
 * Lets Escape, then Tab leave the editor even where Escape means something
 * else, as in a dialog, which it closes: the editor takes the first Escape
 * for itself, before anyone else sees it, and a second one right after goes
 * to the others. Read-only, Tab isn't the editor's, so Escape isn't either.
 */
function takeEscape(view: EditorView): () => void {
  let until = 0
  const onKeyDown = (event: KeyboardEvent) => {
    if (!view.contentDOM.contains(event.target as Node)) return
    if (event.key !== "Escape") {
      until = 0
      return
    }
    if (view.state.readOnly) return
    // One that ends an input method's composition, or is held down, does no more than that.
    if (event.isComposing || event.repeat) return event.stopPropagation()
    if (Date.now() < until) return
    event.stopPropagation()
    until = Date.now() + LEAVE_MS
    view.setTabFocusMode(LEAVE_MS)
  }
  // Radix listens on the document while the event goes down; the window comes before it.
  window.addEventListener("keydown", onKeyDown, true)
  return () => window.removeEventListener("keydown", onKeyDown, true)
}

/**
 * The editable part of `CodeEditor`, which loads this module on first use:
 * nothing else may import it, or CodeMirror ends up in the main bundle.
 */
export default function CodeEditorView({
  value,
  onChange,
  language,
  readOnly,
  placeholder,
  autoFocus,
  attributes,
}: EditableProps) {
  const { t } = useTranslation()
  const hintId = useId()
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  // The text last taken from `value` or given to `onChange`. Not the
  // document's: CodeMirror turns every kind of line break into "\n".
  const known = useRef(value)
  const [config] = useState(() => new Compartment())
  const [loaded, setLoaded] = useState<Language | null>(null)

  useEffect(() => {
    let gone = false
    void loadLanguage(language).then((next) => {
      if (!gone) setLoaded(next)
    })
    return () => {
      gone = true
    }
  }, [language])

  const changed = useEffectEvent((text: string) => {
    known.current = text
    onChange?.(text)
  })
  const configuration = useMemo(() => {
    // Read-only, Tab leaves it as it leaves anything.
    const describedBy = [attributes["aria-describedby"], readOnly ? undefined : hintId].filter(Boolean).join(" ")
    return [
      loaded ?? [],
      EditorState.readOnly.of(readOnly),
      EditorView.contentAttributes.of(describedBy === "" ? attributes : { ...attributes, "aria-describedby": describedBy }),
      placeholder === undefined ? [] : placeholderText(placeholder),
    ]
  }, [loaded, readOnly, placeholder, attributes, hintId])
  const create = useEffectEvent((parent: HTMLElement) => {
    known.current = value
    const view = new EditorView({
      parent,
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        indentation,
        drawSelection(),
        bracketMatching(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        codeTheme,
        config.of(configuration),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(fromValue))) {
            changed(update.state.doc.toString())
          }
        }),
      ],
    })
    if (autoFocus && focusIsFree(parent)) view.focus()
    return view
  })

  useLayoutEffect(() => {
    const view = create(host.current!)
    viewRef.current = view
    const release = takeEscape(view)
    return () => {
      release()
      view.destroy()
      viewRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: config.reconfigure(configuration) })
  }, [config, configuration])

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || value === known.current) return
    known.current = value
    // An undo step of its own, so what it replaced can be had back.
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      annotations: [fromValue.of(true), isolateHistory.of("full")],
    })
  }, [value])

  return (
    <>
      <div ref={host} className="flex min-h-0 flex-col" />
      <span id={hintId} className="sr-only">
        {t("code.leaveHint")}
      </span>
    </>
  )
}
