import { useLayoutEffect, useRef, useState } from "react"

import { checkSessionTitle, type Checked } from "@/api/validation"

/**
 * Renaming a session in place: its title turns into an input
 * (`TitleInput`), where Enter or leaving the input saves and Escape gives
 * up. The title is trimmed and
 * checked before it is sent (`checkSessionTitle`), with the reason shown
 * under the input; a title that didn't change sends nothing. `save` is the
 * call; a failure is the caller's to show (the input closes either way,
 * and the list or session read again has the title the server keeps).
 * `onDone` gives focus back once the input has closed and what stood in
 * its place is shown again: after Enter or Escape always, after a blur
 * only when focus went nowhere (it stays where the user moved it).
 * `check` checks another kind of title (a Library item's name).
 */
export function useTitleEditor({
  title,
  save,
  onDone,
  check = checkSessionTitle,
}: {
  title: string
  save: (title: string) => Promise<unknown>
  onDone?: () => void
  check?: (raw: string) => Checked
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // Set as the input closes, so the blur its removal may cause saves nothing.
  const closed = useRef(true)

  // How the input closed, for the focus to give back once it is gone.
  const closedBy = useRef<"key" | "blur" | null>(null)
  const done = useRef(onDone)
  useLayoutEffect(() => {
    done.current = onDone
  })
  useLayoutEffect(() => {
    if (editing || closedBy.current === null) return
    const by = closedBy.current
    closedBy.current = null
    if (by === "key") return void done.current?.()
    // A blur: focus may still be on its way to where the user moved it.
    const timer = setTimeout(() => {
      const active = document.activeElement
      if (active === null || active === document.body) done.current?.()
    }, 0)
    return () => clearTimeout(timer)
  }, [editing])

  const close = (byKey: boolean) => {
    closed.current = true
    closedBy.current = byKey ? "key" : "blur"
    setEditing(false)
    setProblem(null)
  }
  const start = () => {
    closed.current = false
    setDraft(title)
    setProblem(null)
    setEditing(true)
  }
  // Set at once, so a blur right after Enter doesn't send the title again.
  const inFlight = useRef(false)
  const commit = (byKey: boolean) => {
    if (closed.current || inFlight.current) return
    if (draft.trim() === title) return close(byKey)
    const checked = check(draft)
    if (!checked.ok) return setProblem(checked.problem)
    inFlight.current = true
    setSaving(true)
    save(checked.value)
      .catch(() => {})
      .finally(() => {
        inFlight.current = false
        setSaving(false)
        close(byKey)
      })
  }

  return {
    editing,
    start,
    inputProps: {
      value: draft,
      problem,
      saving,
      onChange: (value: string) => {
        setDraft(value)
        setProblem(null)
      },
      onCommit: commit,
      onCancel: () => {
        if (!inFlight.current) close(true)
      },
    },
  }
}

export type TitleInputProps = ReturnType<typeof useTitleEditor>["inputProps"]
