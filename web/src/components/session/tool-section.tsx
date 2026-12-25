import type { ReactNode } from "react"

/** A part of a tool card under its heading (the command, its output), with an action beside the heading. */
export function Section({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  const heading = <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</h4>
  return (
    <div className="space-y-2">
      {action ? (
        <div className="flex min-h-6 items-center justify-between gap-2">
          {heading}
          {action}
        </div>
      ) : (
        heading
      )}
      {children}
    </div>
  )
}
