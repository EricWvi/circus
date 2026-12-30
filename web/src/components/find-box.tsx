// The find box of a terminal and of a text preview: one look and one way
// of working. It floats in the top right corner of what it searches, over
// it, so it takes no room and nothing moves as it comes and goes. Enter
// and its down arrow go to the next match, Shift+Enter and its up arrow to
// the previous one; Escape and its close button close it. It turns red
// when nothing matches. With `count`, it says which match is current and
// how many there are, in a room as wide as the longest count can be. In a
// narrow box the field keeps at least 7rem: the count gives way first, to
// a compact form ("3/12") and then cut off; its room still stays the same
// while the user types or steps.

import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

import { countRoom } from "./find-count"

export type FindDirection = "next" | "previous"

export interface FindBoxProps {
  /** Names the box and its field ("Find in terminal"). */
  label: string
  value: string
  onChange: (value: string) => void
  onStep: (direction: FindDirection) => void
  onClose: () => void
  /** Nothing matches: the field is red. */
  missing: boolean
  /**
   * Which match is current and how many there are (null: nothing searched
   * yet), with `digits`, the most digits a number can have: the room is as
   * wide as that, so it never changes as the numbers do. Without it, there
   * is no count.
   */
  count?: { result: { current: number; total: number } | null; digits: number }
  className?: string
}

/** It takes focus, with its text selected, as it comes (a new `key` brings it again). */
export function FindBox({ label, value, onChange, onStep, onClose, missing, count, className }: FindBoxProps) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])

  return (
    <div
      role="search"
      aria-label={label}
      className={cn("absolute top-2 right-5 z-10 flex max-w-[calc(100%-1.75rem)] items-center gap-0.5 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md", className)}
      data-find-box
    >
      <Input
        ref={input}
        value={value}
        placeholder={t("find.placeholder")}
        aria-label={label}
        aria-invalid={missing || undefined}
        spellCheck={false}
        autoComplete="off"
        className="h-7 w-44 min-w-28 text-sm"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter and Escape that end or cancel a composition belong to the input method.
          if (event.nativeEvent.isComposing) return
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          } else if (event.key === "Enter") {
            event.preventDefault()
            onStep(event.shiftKey ? "previous" : "next")
          }
        }}
      />
      {count && <FindCount result={value === "" ? null : count.result} digits={count.digits} />}
      <Button variant="ghost" size="icon-sm" aria-label={t("find.previous")} title={t("find.previous")} onClick={() => onStep("previous")}>
        <ChevronUpIcon />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={t("find.next")} title={t("find.next")} onClick={() => onStep("next")}>
        <ChevronDownIcon />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={t("find.close")} title={t("find.close")} onClick={onClose}>
        <XIcon />
      </Button>
    </div>
  )
}

/**
 * "3 of 12", or "No results". Its room is the widest of the longest count
 * and "No results", laid in one grid cell under it, unseen; in a narrow box
 * it gives way before the field does (see `countRoom`) and says "3/12",
 * cut off if even that doesn't fit.
 */
function FindCount({ result, digits }: { result: { current: number; total: number } | null; digits: number }) {
  const { t } = useTranslation()
  const widest = "8".repeat(Math.max(1, digits))
  const room = useRef<HTMLSpanElement>(null)
  const longest = useRef<HTMLSpanElement>(null)
  const shortest = useRef<HTMLSpanElement>(null)
  const [layout, setLayout] = useState<{ width: number; form: "full" | "compact" } | null>(null)
  const form = layout?.form ?? "full"
  useLayoutEffect(() => {
    const cell = room.current
    const field = cell?.parentElement?.querySelector("input")
    const full = longest.current
    const compact = shortest.current
    if (!cell || !field || !full || !compact || typeof ResizeObserver === "undefined") return
    const padding = 12
    const fit = () => {
      const fullWidth = full.getBoundingClientRect().width
      // Not laid out (no width at all): the whole form, as it comes.
      if (fullWidth === 0) return
      const shared = field.getBoundingClientRect().width + cell.getBoundingClientRect().width
      // The field's `w-44` and `min-w-28`, in the page's rem (the interface size scales it).
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      const next = countRoom(shared, Math.max(fullWidth, compact.getBoundingClientRect().width) + padding, compact.getBoundingClientRect().width + padding, {
        natural: 11 * rem,
        least: 7 * rem,
      })
      setLayout((was) => (was && Math.abs(was.width - next.width) < 0.5 && was.form === next.form ? was : next))
    }
    fit()
    const observer = new ResizeObserver(fit)
    for (const element of [cell, field, full, compact]) observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const count = (current: number | string, total: number | string) =>
    t(form === "full" ? "find.count" : "find.countCompact", { current, total })
  const text = result === null ? "" : result.total === 0 ? t("find.none") : count(result.current + 1, result.total)
  const cell = "col-start-1 row-start-1 whitespace-nowrap"
  return (
    <span
      ref={room}
      className="grid min-w-0 shrink-0 overflow-hidden px-1.5 text-xs text-muted-foreground tabular-nums"
      style={layout ? { width: layout.width } : undefined}
      data-find-count
      data-form={form}
    >
      <span ref={longest} className={cn(cell, "invisible")} aria-hidden>
        {t("find.count", { current: widest, total: widest })}
      </span>
      {/* The compact form's width, measured out of the way. */}
      <span ref={shortest} className="invisible absolute whitespace-nowrap" aria-hidden>
        {t("find.countCompact", { current: widest, total: widest })}
      </span>
      <span className={cn(cell, "invisible")} aria-hidden>
        {t("find.none")}
      </span>
      <span role="status" className={cn(cell, "min-w-0 overflow-hidden text-ellipsis", result?.total === 0 && "text-destructive")}>
        {text}
      </span>
    </span>
  )
}
