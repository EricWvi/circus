import { useEffect, useId, useRef } from "react"
import { useTranslation } from "react-i18next"

import { Input } from "@/components/ui/input"
import type { TitleInputProps } from "@/hooks/use-title-editor"
import { cn } from "@/lib/utils"

/** The input `useTitleEditor` puts in a title's place, with the reason a title is refused under it. */
export function TitleInput({
  value,
  problem,
  saving,
  onChange,
  onCommit,
  onCancel,
  className,
  label,
  placeholder,
}: TitleInputProps & {
  className?: string
  /** What the input names; a session's title by default. */
  label?: string
  placeholder?: string
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const input = ref.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [])
  const problemId = useId()
  return (
    <span className={cn("relative flex min-w-0 flex-1 flex-col", className)}>
      <Input
        ref={ref}
        value={value}
        aria-label={label ?? t("session.titleLabel")}
        aria-invalid={problem !== null || undefined}
        aria-describedby={problem !== null ? problemId : undefined}
        readOnly={saving}
        placeholder={placeholder ?? t("session.untitled")}
        className="h-7 px-2 py-0.5"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Keys that pick or dismiss an input method's candidates are its own.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === "Enter") {
            event.preventDefault()
            onCommit(true)
          } else if (event.key === "Escape") {
            // Only the input: a sheet or dialog around it stays.
            event.preventDefault()
            event.stopPropagation()
            onCancel()
          }
        }}
        // Focus went where the user moved it: it stays there.
        onBlur={() => onCommit(false)}
      />
      {problem !== null && (
        <span
          id={problemId}
          role="alert"
          className="absolute top-full left-0 z-10 mt-1 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-destructive shadow-sm"
        >
          {problem}
        </span>
      )}
    </span>
  )
}
