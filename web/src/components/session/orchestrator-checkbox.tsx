import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Checkbox } from "@/components/ui/checkbox"
import { keyboardNavigation } from "@/lib/input-modality"
import { cn } from "@/lib/utils"

/** How long the pointer rests on the label before its explanation shows. */
export const EXPLANATION_DELAY_MS = 500

/** The least room the explanation keeps from the window's edges, in pixels. */
const EDGE_PX = 8

/**
 * Whether a new session is an orchestrator, which can create and manage
 * agents. Its explanation is a small popover laid out like a tooltip,
 * without an info icon: it shows while the pointer rests on the label (not
 * on the box), after a short delay, and while the box has keyboard focus.
 */
export function OrchestratorCheckbox({
  checked,
  disabled,
  onCheckedChange,
}: {
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const explanationId = `${id}-explanation`
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const open = hovered || focused
  // How far the explanation moves left to stay inside the window (a narrow
  // screen puts the checkbox near its right edge); its arrow stays on the
  // label. Measured without transforms: it zooms in as it opens.
  const wrapper = useRef<HTMLDivElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const [shift, setShift] = useState(0)
  useLayoutEffect(() => {
    if (!open || !wrapper.current || !popover.current) return setShift(0)
    const left = wrapper.current.getBoundingClientRect().left
    const overflow = left + popover.current.offsetWidth - (window.innerWidth - EDGE_PX)
    setShift(Math.max(0, Math.min(overflow, left - EDGE_PX)))
  }, [open])

  return (
    <div ref={wrapper} className="relative flex shrink-0 items-center gap-1.5 px-2">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        aria-describedby={open ? explanationId : undefined}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        // Only keyboard focus explains it (the focus ring rule, see
        // docs/design/focus.md): a click on the box or its label focuses
        // the box too (not in Safari), and the pointer has left by then.
        onFocus={(event) => setFocused(keyboardNavigation() && event.currentTarget.matches(":focus-visible"))}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.stopPropagation()
            setFocused(false)
            setHovered(false)
          }
        }}
      />
      <label
        htmlFor={id}
        className={cn(
          "text-xs text-muted-foreground select-none",
          disabled ? "opacity-50" : "cursor-pointer hover:text-foreground",
        )}
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return
          clearTimeout(timer.current)
          timer.current = setTimeout(() => setHovered(true), EXPLANATION_DELAY_MS)
        }}
        onPointerLeave={() => {
          clearTimeout(timer.current)
          setHovered(false)
        }}
      >
        {t("projects.orchestrator")}
      </label>
      {open && (
        <div
          ref={popover}
          id={explanationId}
          role="tooltip"
          style={{ left: -shift }}
          className="pointer-events-none absolute bottom-full z-50 mb-2 w-max max-w-[min(20rem,calc(100vw-2rem))] animate-in rounded-md bg-foreground px-3 py-1.5 text-xs text-background fade-in-0 zoom-in-95"
        >
          {t("projects.orchestratorExplanation")}
          <span
            aria-hidden
            className="absolute top-full size-2.5 -translate-y-1/2 rotate-45 rounded-[2px] bg-foreground"
            style={{ left: 16 + shift }}
          />
        </div>
      )}
    </div>
  )
}
