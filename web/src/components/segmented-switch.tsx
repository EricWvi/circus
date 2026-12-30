// A small segmented switch between a few choices: a preview's "Rendered |
// Source", the Files tab search's "Files | Content". A group of buttons,
// the chosen one pressed (`aria-pressed`) and filled.

import type { HTMLAttributes } from "react"

import { cn } from "@/lib/utils"

export interface SegmentedSwitchProps<T extends string> extends Omit<HTMLAttributes<HTMLDivElement>, "onChange"> {
  /** Names the group for screen readers. */
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
  /** Its room only, unseen and out of reach (a switch to come). */
  reserved?: boolean
}

export function SegmentedSwitch<T extends string>({ label, value, options, onChange, reserved = false, className, ...props }: SegmentedSwitchProps<T>) {
  return (
    <div
      className={cn("flex shrink-0 rounded-md border p-0.5 text-xs text-muted-foreground", reserved && "invisible", className)}
      role={reserved ? undefined : "group"}
      aria-label={reserved ? undefined : label}
      aria-hidden={reserved || undefined}
      inert={reserved}
      {...props}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          className={cn(
            "rounded-sm px-2 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            value === option.value ? "bg-muted text-foreground" : "hover:text-foreground",
          )}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
